"""The project of a session, out of the index that the app writes into the root engine home
(`src/main/projects/index-file.ts`). The app owns the projects; this only reads, and leaves it a note of each job that a
bot made. Imports without the engine.

A session is in the project of its own link; else of the session it came from (a compression, a branch, a sub-agent's
conversation), and so on back; else of the scheduled job that it runs; else of the kanban task, or of its board. An empty
link is the owner's "not in a project", and nothing after it is asked.

It runs in every turn and before every tool call of every bot, so whatever goes wrong here means "no project", and nothing
is said. Only when it is sure that there is none any more is the bot told that the earlier text no longer holds.
"""

from __future__ import annotations

import contextlib
import json
import os
import re
import sqlite3
import stat
from pathlib import Path

INDEX_FILE = "nisso-projects-index.json"
EVENTS_FILE = "nisso-projects-events.jsonl"
VERSION = 1
SESSION_ARG = "_nisso_session"
PROJECT_ARG = "_nisso_project"
# How the engine names the tools of the app's own MCP server (`APP_NAMES.appMcp`).
TOOL_PREFIX = "mcp__nisso_goals__"
STAMPED = frozenset(TOOL_PREFIX + t for t in (
    "propose_project", "add_to_project", "list_projects", "doc_write", "doc_append", "publish_app"))

_SHARE = re.compile(r"share-[0-9a-f]{16}")
_SHARE_FILES = ("nisso-share.json", "nisso-jail.json")
_JOB_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,127}")
_CRON_SESSION = re.compile(r"cron_(.+)_\d{8}_\d{6}")  # runs of older engines; now the admission names the job
_CRON_REQUEST = re.compile(r"cron:([^:]+):[^:]+")
_TAG = re.compile(r'<nisso-project id="([^"]*)" rev="([^"]*)">')
_OWN_TAG = re.compile(r"<(?=\s*/?\s*nisso-project)", re.IGNORECASE)
_SUMMARY = ("[CONTEXT COMPACTION", "[CONTEXT SUMMARY]")
_MAPS = ("projects", "sessions", "jobs", "tasks", "boards")
_CANCELLED = ('<nisso-project id="" rev="">\n'
              "This conversation is in no project now. The project text earlier in this conversation no longer applies.\n"
              "</nisso-project>")
_MAX_PARENTS = 64
_MAX_REMEMBERED = 5000
_BUSY_SECONDS = 0.1

_read: dict[str, tuple[tuple, dict | None]] = {}  # index file -> its state on the disk, its content
_origins: dict[tuple[str, str], tuple[str | None, str | None]] = {}  # home, session -> parent, job: they never change


class Unsure(Exception):
    """There may be a project: something could not be read, or the index does not fit together."""


def forget() -> None:
    """For tests."""
    _read.clear()
    _origins.clear()


# ---- whose call it is, and the index ----

def _place() -> tuple[Path, Path, str] | None:
    """The bot's home, the root home and the bot's name; None for a guest's bot, which has no projects."""
    try:
        from hermes_constants import get_hermes_home
    except ImportError:
        home = Path(os.environ["HERMES_HOME"])
    else:
        home = Path(get_hermes_home())
    if home.parent.name != "profiles":
        return home, home, "default"
    if _SHARE.fullmatch(home.name) or any((home / f).exists() for f in _SHARE_FILES):
        return None
    return home, home.parent.parent, home.name


def _index(root: Path) -> dict | None:
    """The index; None when there is none or it cannot be used."""
    path = root / INDEX_FILE
    try:
        st = path.stat()
    except OSError:
        return None
    if not stat.S_ISREG(st.st_mode):  # reading a pipe would wait for its other end
        return None
    state = (st.st_mtime_ns, st.st_size, st.st_ino)
    known = _read.get(str(path))
    if known and known[0] == state:
        return known[1]
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        ok = isinstance(data, dict) and data.get("v") == VERSION and (
            data.get("enabled") is False or (data.get("enabled") is True and all(isinstance(data.get(m), dict) for m in _MAPS)))
    except Exception:  # noqa: BLE001 - also a RecursionError
        ok = False
    index = data if ok else None
    _read[str(path)] = (state, index)
    return index


# ---- the project of a session ----

def _origin(home: Path, session: str) -> tuple[str | None, str | None]:
    """The session that this one came from, and the scheduled job that it runs, out of the engine's store. Raises
    Unsure when that cannot be read."""
    key = (str(home), session)
    if key in _origins:
        return _origins[key]
    try:
        with contextlib.closing(sqlite3.connect(f"{(home / 'state.db').as_uri()}?mode=ro", uri=True, timeout=_BUSY_SECONDS)) as db:
            row = db.execute("SELECT parent_session_id FROM sessions WHERE id = ?", (session,)).fetchone()
            if row is None:
                return None, None  # it may come
            run = db.execute("SELECT request_id FROM session_admissions WHERE principal_id = 'cron-owner' AND target_session_id = ?"
                             " ORDER BY seq LIMIT 1", (session,)).fetchone()
    except (sqlite3.Error, ValueError) as e:
        raise Unsure from e
    job = _CRON_REQUEST.fullmatch(str(run[0])) if run else None
    if len(_origins) >= _MAX_REMEMBERED:
        _origins.clear()
    _origins[key] = found = (row[0] or None, job.group(1) if job else None)
    return found


def _worker_task() -> tuple[str, str] | None:
    """The board and the task of the kanban worker that this process is."""
    task, board = (os.environ.get(k, "").strip() for k in ("HERMES_KANBAN_TASK", "HERMES_KANBAN_BOARD"))
    return (board or "default", task) if task else None


def _project_id(index: dict, home: Path, bot: str, session: str, parent: str = "") -> str | None:
    sessions, jobs, ran, sure = index["sessions"], index["jobs"], [], True
    seen: set[str] = set()
    while (sessions or jobs) and session and session not in seen and len(seen) < _MAX_PARENTS:
        seen.add(session)
        link = sessions.get(f"{bot}/{session}")
        if link is not None:
            return link or None
        try:
            before, job = _origin(home, session)
        except Unsure:
            # The engine may still have said what comes before, and that may have a link.
            before, job, sure = None, None, False
        named = _CRON_SESSION.fullmatch(session)
        if job or named:
            ran.append(job or named.group(1))
        session, parent = parent or before or "", ""
    for job in ran:
        if link := jobs.get(f"{bot}/{job}"):
            return link
    if worker := _worker_task():
        link = index["tasks"].get("/".join(worker))
        if link := link if link is not None else index["boards"].get(worker[0]):
            return link
    if not sure or len(seen) >= _MAX_PARENTS:
        raise Unsure
    return None


def _project(index: dict, home: Path, bot: str, session: str, parent: str = "") -> tuple[str, dict] | None:
    """None: it is in none, for sure. Raises Unsure otherwise."""
    if not index["projects"]:
        return None
    found = _project_id(index, home, bot, session, parent)
    if found is None:
        return None
    project = index["projects"].get(found) if isinstance(found, str) else None
    if not isinstance(project, dict):
        raise Unsure
    return found, project


# ---- what the model is told ----

def _line(value) -> str:
    return _OWN_TAG.sub("‹", " ".join(value.split())) if isinstance(value, str) else ""


def _block(project_id: str, project: dict) -> str | None:
    name = _line(project.get("name"))
    if not name:
        return None
    text = project.get("description")
    description = _OWN_TAG.sub("‹", text.strip()) if isinstance(text, str) else ""
    folder, board = _line(project.get("folder")), _line(project.get("board"))
    return "\n".join([
        f'<nisso-project id="{project_id}" rev="{project.get("rev")}">',
        f'This conversation belongs to the project "{name}".',
        *([f"Description by the owner: {description}"] if description else []),
        *([f"Documents folder: {folder} (save the project's documents here)"] if folder else []),
        *([f"Task board: {board} (create the project's tasks on this board)"] if board else []),
        "Use project_overview to see the rest of the project.",
        "</nisso-project>",
    ])


def _sent(message) -> str:
    """What the model got as this message of the user. Nothing for a summary: it may say of the block what it likes."""
    if not isinstance(message, dict) or message.get("role") != "user" or message.get("_compressed_summary"):
        return ""
    text, sidecar = message.get("content"), message.get("api_content")
    if isinstance(sidecar, str) and sidecar:
        text = sidecar
    elif isinstance(text, list):
        text = "\n".join(p["text"] for p in text if isinstance(p, dict) and isinstance(p.get("text"), str))
    return text if isinstance(text, str) and not any(s in text for s in _SUMMARY) else ""


def _told(history) -> tuple[str, str] | None:
    """The project and the revision that the conversation was last told of."""
    for message in reversed(history or []):
        if tags := _TAG.findall(_sent(message)):
            return tags[-1]
    return None


# ---- the hooks ----

def project_context(session_id="", parent_session_id="", conversation_history=None, **_) -> dict | None:
    """pre_llm_call: the project's block, once for each revision. The engine keeps it in the conversation, so it is sent
    again only after an edit, or when a compression took it out. Once the project no longer holds, that is said, also once."""
    try:
        place = _place()
        index = place and _index(place[1])
        if not index:
            return None
        found = _project(index, place[0], place[2], session_id, parent_session_id) if index["enabled"] else None
        told = _told(conversation_history)
        if not found:
            return {"context": _CANCELLED} if told and told[0] else None
        if told == (found[0], str(found[1].get("rev"))):
            return None
        block = _block(*found)
        return {"context": block} if block else None
    except Exception:  # noqa: BLE001
        return None


def _sure_project(index: dict | None, home: Path, bot: str, session: str) -> str:
    """The project's id; "" when there is none, or when that is not sure."""
    try:
        found = _project(index, home, bot, session) if index else None
    except Exception:  # noqa: BLE001 - the stamp must go on the call all the same
        return ""
    return found[0] if found else ""


def _board(index: dict, place: tuple[Path, Path, str], session: str) -> str | None:
    found = _project(index, place[0], place[2], session)
    board = found and found[1].get("board")
    # A board that was made on the owner's other machine may not be here, and the engine would refuse the task.
    return board if board and (board == "default" or (place[1] / "kanban" / "boards" / board / "board.json").is_file()) else None


def project_board(session: str) -> str | None:
    """The board of the conversation's project; None without one, or when that is not sure."""
    try:
        place = _place()
        index = place and _index(place[1])
        return _board(index, place, session) if index and index["enabled"] else None
    except Exception:  # noqa: BLE001
        return None


def stamp_tool(tool_name="", args=None, session_id="", **_) -> dict | None:
    """pre_tool_call: the app's tools that act in a project get the session of the call and its project, over anything
    of those names that the model put in (the app cannot tell the project of a scheduled run or of a worker); a new task goes to the project's board when the call names none."""
    try:
        if tool_name not in STAMPED and tool_name != "kanban_create":
            return None
        place = _place()
        if place is None:
            return None
        index = _index(place[1])
        if index is not None and not index["enabled"]:
            return None
        if tool_name in STAMPED:
            # Also without an index: what the model put there must never pass for the engine's word.
            return {"action": "modify", "args": {SESSION_ARG: session_id or "", PROJECT_ARG: _sure_project(index, place[0], place[2], session_id)}}
        # A worker cannot leave its own board.
        if index is None or (args or {}).get("board") or _worker_task():
            return None
        board = _board(index, place, session_id)
        if not board:
            return None
        return {"action": "modify", "args": {"board": board}}
    except Exception:  # noqa: BLE001
        return None


def note_job(tool_name="", args=None, result=None, session_id="", **_) -> None:
    """post_tool_call: a job that a bot made is noted for the app, which puts it into the project (one JSON line)."""
    try:
        if tool_name != "cronjob_manage" or str(args.get("action")).strip().lower() != "create":
            return
        place = _place()
        index = place and _index(place[1])
        if not index or not index["enabled"] or not index["projects"]:
            return
        made = json.loads(result)
        job = made.get("job_id")
        if made.get("success") is not True or not isinstance(job, str) or not _JOB_ID.fullmatch(job):
            return
        try:
            found = _project(index, place[0], place[2], session_id)
        except Unsure:
            found = None  # the app finds it out
        event = {"profile": place[2], "job": job, "session": session_id, **({"project": found[0]} if found else {})}
        fd = os.open(place[1] / EVENTS_FILE, os.O_WRONLY | os.O_APPEND | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC, 0o600)
        try:
            # In one write, so that no other line gets into it; the first newline ends a line that was cut.
            os.write(fd, b"\n" + json.dumps(event).encode() + b"\n")
        finally:
            os.close(fd)
    except Exception:  # noqa: BLE001
        return
