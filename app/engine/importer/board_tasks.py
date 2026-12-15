"""The tasks of another install's boards: counts them, and copies them onto the boards of Nisso's engine.

The boards belong to the install, not to one agent. They are written with SQL and not through the engine: its own board
import makes a new board each time, and leaves open tasks where its dispatcher starts them at once."""

from __future__ import annotations

import contextlib
import json
import os
import re
import sqlite3
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from import_shared import Refused, copy_database, copy_file, query_source

DEFAULT = "default"
# As the engine has them (hermes_cli/kanban_db.py).
_SLUG = re.compile(r"[a-z0-9][a-z0-9_-]{0,63}")
_TASK_ID = re.compile(r"[\w-]{1,64}")
_CLOSED = ("done", "archived")
_TABLES = ("tasks", "task_links", "task_comments", "task_events", "task_runs", "task_attachments")
# What only means something where the task ran. A worker's pid above all: the engine ends what it finds under it.
_LOCAL = {
    "claim_lock", "claim_expires", "worker_pid", "worker_started_at", "current_run_id", "last_heartbeat_at", "session_id",
    "project_id", "workspace_path", "branch_name",
}
Row = dict[str, Any]


@dataclass(frozen=True)
class Board:
    slug: str
    home: Path

    @property
    def folder(self) -> Path:
        return self.home / "kanban" / "boards" / self.slug

    @property
    def db(self) -> Path:
        return self.home / "kanban.db" if self.slug == DEFAULT else self.folder / "kanban.db"

    @property
    def attachments(self) -> Path:
        return (self.home / "kanban" if self.slug == DEFAULT else self.folder) / "attachments"

    @property
    def mark(self) -> Path:
        """What makes the folder a board for the engine."""
        return self.folder / "board.json"

    def meta(self) -> dict:
        try:
            found = json.loads(self.mark.read_text(encoding="utf-8-sig"))
        except (OSError, ValueError):
            return {}
        return found if isinstance(found, dict) else {}


def boards_of(root: Path) -> list[Board]:
    """The boards in use. One that was put away leaves a folder whose mark says so."""
    found = [Board(DEFAULT, root)]
    with contextlib.suppress(OSError):
        for d in sorted((root / "kanban" / "boards").iterdir()):
            board = Board(d.name, root)
            if d.name != DEFAULT and _SLUG.fullmatch(d.name) and board.mark.is_file() and not board.meta().get("archived"):
                found.append(board)
    return [b for b in found if b.db.is_file()]


def _has_tasks(c: sqlite3.Connection) -> bool:
    return c.execute("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'tasks'").fetchone() is not None


def count_tasks(root: Path, work: Path) -> tuple[int, bool]:
    """How many tasks there are, and whether all boards could be read."""
    n, whole = 0, True
    for board in boards_of(root):
        try:
            n += query_source(board.db, work, lambda c: c.execute("SELECT count(*) FROM tasks").fetchone()[0] if _has_tasks(c) else 0)
        except Refused:
            whole = False
    return n, whole


def copy_tasks(root: Path, home: Path, bots: dict[str, str], work: Path) -> dict:
    """Copies what is not there yet. `bots`: which bot an agent became. Each board comes as a whole or not at all."""
    report: dict[str, Any] = {"tasks": 0, "existing": 0, "paused": 0, "unassigned": 0, "models_cleared": 0, "lost_files": 0,
                              "unreadable": [], "archived": []}
    for old in boards_of(root):
        name = str(old.meta().get("name") or old.slug)
        new = Board(old.slug, home)
        try:
            found = _read(old.db, work)
        except Refused:
            report["unreadable"].append(name)
            continue
        if not found["tasks"]:
            continue
        if new.meta().get("archived"):
            report["archived"].append(name)
            continue
        _Copy(old, new, root, bots, report).run(found)
    return report


def _read(db: Path, work: Path) -> dict[str, list[Row]]:
    copy = work / "board.db"
    copy_database(db, copy)
    try:
        with contextlib.closing(sqlite3.connect(copy)) as c:
            c.row_factory = sqlite3.Row
            c.text_factory = lambda b: b.decode("utf-8", "replace")
            there = {r[0] for r in c.execute("SELECT name FROM sqlite_master WHERE type = 'table'")}
            # An older engine lacks some of them.
            return {t: [dict(r) for r in c.execute(f"SELECT * FROM {t} ORDER BY rowid")] if t in there else [] for t in _TABLES}
    except sqlite3.Error as e:
        raise Refused("unreadable") from e
    finally:
        copy.unlink(missing_ok=True)


class _Copy:
    def __init__(self, old: Board, new: Board, root: Path, bots: dict[str, str], report: dict):
        self.old, self.new, self.root, self.bots, self.report = old, new, root, bots, report
        self.columns: dict[str, set[str]] = {}

    def run(self, found: dict[str, list[Row]]) -> None:
        self.new.db.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        with contextlib.closing(sqlite3.connect(self.new.db, timeout=30, isolation_level=None)) as c:
            c.execute("PRAGMA busy_timeout=30000")
            if not _has_tasks(c):
                from hermes_cli.kanban_db import SCHEMA_SQL  # noqa: PLC0415 - only the core pack has it

                c.execute("PRAGMA journal_mode=WAL").fetchone()
                c.executescript(SCHEMA_SQL)
            self.columns = {t: {r[1] for r in c.execute(f"PRAGMA table_info({t})")} for t in _TABLES}
            before = {r[0] for r in c.execute("SELECT id FROM tasks")}
            ids = {t["id"] for t in found["tasks"]} - before
            mine = {t: [r for r in rows if r.get("id" if t == "tasks" else "child_id" if t == "task_links" else "task_id") in ids]
                    for t, rows in found.items()}
            # The files first, so that no row ever names one that is not there.
            files = self._files(mine["task_attachments"])
            c.execute("BEGIN IMMEDIATE")
            try:
                counts = self._write(c, mine, files)
                c.execute("COMMIT")
            except BaseException:
                with contextlib.suppress(sqlite3.Error):
                    c.execute("ROLLBACK")
                raise
        # Last: the app looks at a board as soon as it has this, and what came later would be news to it.
        if self.new.slug != DEFAULT and not self.new.mark.exists():
            self._write_mark()
        self.report["existing"] += len(found["tasks"]) - len(ids)
        self.report["lost_files"] += len(mine["task_attachments"]) - len(files)
        for k, n in counts.items():
            self.report[k] += n

    def _files(self, rows: list[Row]) -> dict[Any, str]:
        """Copies the attachments. Only what lies in the old install: a row can name any file of this Mac."""
        root, out = Path(os.path.realpath(self.root)), {}
        for r in rows:
            path = r.get("stored_path")
            if not isinstance(path, str) or "\0" in path or not _TASK_ID.fullmatch(str(r["task_id"])):
                continue
            real = Path(os.path.realpath(path))
            if not real.is_relative_to(root) or not real.is_file():
                continue
            target = self.new.attachments / r["task_id"] / Path(path).name
            target.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
            copy_file(real, target)
            out[r["id"]] = str(target)
        return out

    def _write(self, c: sqlite3.Connection, rows: dict[str, list[Row]], files: dict[Any, str]) -> dict[str, int]:
        now = int(time.time())
        counts = {"tasks": 0, "paused": 0, "unassigned": 0, "models_cleared": 0}
        runs: dict[Any, int] = {}
        for r in rows["task_runs"]:
            # A run that nobody ended is not running here.
            over = {} if r.get("status") != "running" else {"status": "released", "outcome": r.get("outcome") or "reclaimed", "ended_at": r.get("ended_at") or now}
            runs[r["id"]] = self._insert(c, "task_runs", {**_plain(r), "profile": self._bot(r.get("profile")), **over})

        # The app tells of events above the last one that it knows. On a board that it can know, the old ones go below all.
        last = max((e["id"] for e in rows["task_events"]), default=0)
        lowest, n = c.execute("SELECT min(id), count(*) FROM task_events").fetchone()
        is_known = self.new.slug == DEFAULT or self.new.mark.exists() or n > 0
        extra = len(rows["tasks"])
        shift = min(lowest or 1, 1) - 1 - extra - last if is_known else 0
        newest: dict[str, str] = {}
        for e in rows["task_events"]:
            self._insert(c, "task_events", {**e, "id": e["id"] + shift, "run_id": runs.get(e.get("run_id"))})
            if e["kind"] in ("blocked", "unblocked"):
                newest[e["task_id"]] = e["kind"]

        at = last + shift
        for t in rows["tasks"]:
            row, was = {**_plain(t), "created_by": self._bot(t.get("created_by"))}, t.get("status")
            row["assignee"] = self._bot(t.get("assignee"))
            counts["tasks"] += 1
            if was not in _CLOSED:
                self._open_task(t, row, counts)
                at += 1
                if was != "blocked":
                    # No one starts a task in this column but the user. In `triage` the engine would go on with it.
                    row["status"] = "scheduled"
                    counts["paused"] += 1
                    self._insert(c, "task_events", {"id": at, "task_id": t["id"], "kind": "scheduled", "payload": json.dumps({"imported_from": was}), "created_at": now})
                elif newest.get(t["id"]) != "blocked":
                    # Without it the engine takes the block for one that passes by itself.
                    self._insert(c, "task_events", {"id": at, "task_id": t["id"], "kind": "blocked", "payload": None, "created_at": now})
            self._insert(c, "tasks", row)
        for r in rows["task_comments"]:
            self._insert(c, "task_comments", {**_plain(r), "author": self._bot(r.get("author"))})
        for r in rows["task_attachments"]:
            if r["id"] in files:
                self._insert(c, "task_attachments", {**_plain(r), "stored_path": files[r["id"]], "uploaded_by": self._bot(r.get("uploaded_by"))})
        for r in rows["task_links"]:
            c.execute("INSERT OR IGNORE INTO task_links (parent_id, child_id) VALUES (?, ?)", (r["parent_id"], r["child_id"]))
        return counts

    def _open_task(self, old: Row, row: Row, counts: dict[str, int]) -> None:
        """What a task needs to be worked on here."""
        if old.get("assignee") and old["assignee"] not in self.bots:
            row["assignee"] = None
            counts["unassigned"] += 1
        if old.get("model_override"):  # the bot may have no way to that model
            counts["models_cleared"] += 1
        row.update(model_override=None, provider_override=None, consecutive_failures=0, last_failure_error=None)
        if old.get("workspace_kind") not in (None, "scratch"):
            # A folder of the user is as good here. One in the old install is not, and without any the task could not start.
            path = old.get("workspace_path")
            if isinstance(path, str) and os.path.isabs(path) and os.path.isdir(path) and not Path(os.path.realpath(path)).is_relative_to(os.path.realpath(self.root)):
                row.update(workspace_path=path, branch_name=old.get("branch_name"))
            else:
                row["workspace_kind"] = "scratch"

    def _bot(self, name: Any) -> Any:
        return self.bots.get(name, name) if isinstance(name, str) else name

    def _insert(self, c: sqlite3.Connection, table: str, row: Row) -> int:
        # What is not set is left to the table, which may want a value where the older one had none.
        row = {k: v for k, v in row.items() if v is not None and k in self.columns[table]}
        return c.execute(f"INSERT INTO {table} ({', '.join(row)}) VALUES ({', '.join('?' * len(row))})", list(row.values())).lastrowid

    def _write_mark(self) -> None:
        old = self.old.meta()
        text = {k: str(old.get(k) or "") for k in ("description", "icon", "color")}
        meta = {"slug": self.new.slug, "name": str(old.get("name") or self.new.slug), **text, "default_workdir": None, "project_id": None,
                "created_at": int(time.time()), "archived": False}
        part = self.new.mark.with_name(f"board.json.{os.getpid()}.part")
        part.write_text(json.dumps(meta, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        os.replace(part, self.new.mark)


def _plain(row: Row) -> Row:
    """Without its number, which can be taken here, and without what belongs to the old place. A task's id is no number."""
    return {k: v for k, v in row.items() if k not in _LOCAL and not (k == "id" and isinstance(v, int))}
