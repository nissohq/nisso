"""Standalone CLI for the app: saves through the same guards as the agent, imports, stats, lists,
daily logs and consistent snapshots. No engine import. JSON on stdout; exit 0 on success, 1 on error.

    python -I <plugins>/nisso_memory/__main__.py <cmd> --home <HERMES_HOME> [--agent <id>] …

Commands:
    save --tier T --keywords K --source app|import [--allow-duplicate]   (content on stdin)
    import --jsonl FILE [--exact-duplicates]   each line {content, tier?, keywords?, created_at?}; source 'import';
                               with the flag only exact repeats are refused and "refused" lists every skipped line
    stats
    list [--limit N] [--offset N] [--tier T]
    daily [--date YYYY-MM-DD]
    forget --author share-<id> (--memory ID | --log ID | --all)   takes back what a guest taught
    snapshot --out FILE        VACUUM INTO a new file (refuses an existing one)
    changes --since N --origin ID --out FILE [--limit N]   this machine's changed rows as JSONL (spec 2026-12-12 §7.2)
    apply --jsonl FILE --self ID   the other machine's rows, through the merge rules and the dedup guard (sync.py)
    memfile --name MEMORY.md|USER.md --text-file F --expect-sha256 S   writes the engine's own memory file under its
                               lock (<file>.lock, as the engine's memory tool takes it), only if it still holds what the
                               app read (sha256 of the bytes; of b"" for a missing file)
    jobs --off-until TS        the daily digest and cooling stay off here until TS (0: on); the VPS runs them
    bridge --port N [--token-file F]   the built-in Hindsight's LLM bridge (llm_bridge.py; no --home,
                               no JSON contract: it serves until SIGTERM)
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import sqlite3
import sys
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

from . import config as cfgmod
from . import guards
from . import sync as syncmod
from .store import TIERS, Store, db_path

MAX_STDIN = 64 * 1024
CLI_SOURCES = ("app", "import")
_SHARE = re.compile(r"share-[0-9a-f]{16}")


class CliError(Exception):
    pass


def _out(obj: dict) -> None:
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")


def _abs(p: str, what: str) -> Path:
    path = Path(p)
    if not path.is_absolute():
        raise CliError(f"{what} must be an absolute path")
    return path


def _fmt(ts: int | None, tz: str) -> str | None:
    return None if ts is None else datetime.fromtimestamp(ts, ZoneInfo(tz)).strftime("%Y-%m-%d %H:%M")


def _open(home: Path, *, create: bool) -> tuple[Store | None, str]:
    cfg = cfgmod.load(home)
    tz = cfgmod.resolve_tz(cfg, home)
    if not create and not db_path(home).exists():
        return None, tz
    return Store(db_path(home), tz=tz), tz


def _row(r, tz: str) -> dict:
    return {"id": r["id"], "agent_id": r["agent_id"], "content": r["content"], "tier": r["tier"],
            "keywords": r["keywords"], "source": r["source"], "created_at": _fmt(r["created_at"], tz),
            "embedding_model": r["embedding_model"]}


def cmd_save(a, home: Path, agent: str) -> int:
    content = sys.stdin.read(MAX_STDIN + 1)
    if len(content) > MAX_STDIN:
        raise CliError("content too long")
    store, _tz = _open(home, create=True)
    try:
        r = guards.save(store, agent, content, tier=a.tier, keywords=a.keywords, source=a.source,
                        allow_duplicate=a.allow_duplicate, strict_commands=cfgmod.load(home).strict_command_filter)
    finally:
        store.close()
    _out(r.to_dict())
    return 0 if r.ok else 1


def cmd_import(a, home: Path, agent: str) -> int:
    src = _abs(a.jsonl, "--jsonl")
    # Split on \n only: splitlines() also cuts at U+2028 / U+0085, which JSON.stringify leaves raw.
    lines = src.read_text(encoding="utf-8").split("\n")
    store, _tz = _open(home, create=True)
    strict = cfgmod.load(home).strict_command_filter
    res = {"ok": True, "imported": 0, "duplicates": 0, "rejected": 0, "errors": []}
    exact = bool(a.exact_duplicates)
    refused: list[dict] = []
    if exact:
        res["refused"] = refused
    try:
        for n, line in enumerate(lines, 1):
            if not line.strip():
                continue
            try:
                item = json.loads(line)
                if not isinstance(item, dict):
                    raise ValueError("not an object")
            except ValueError:
                res["errors"].append({"line": n, "error": "invalid JSON"})
                refused.append({"line": n, "reason": "invalid JSON"})
                continue
            tier = item.get("tier") or "warm"
            created = item.get("created_at")
            if created is not None and (not isinstance(created, int) or isinstance(created, bool) or created < 0):
                res["errors"].append({"line": n, "error": "created_at must be unix seconds"})
                refused.append({"line": n, "reason": "created_at must be unix seconds"})
                continue
            kw = item.get("keywords")
            if isinstance(kw, list):
                kw = ", ".join(str(k) for k in kw)
            r = guards.save(store, agent, item.get("content") or "", tier=tier,
                            keywords=kw if isinstance(kw, str) else None, source="import", strict_commands=strict,
                            created_at=created, exact_only=exact)
            if r.ok:
                res["imported"] += 1
            elif r.error == "duplicate":
                res["duplicates"] += 1
            elif r.error == "rejected_by_content_filter":
                res["rejected"] += 1
            else:
                res["errors"].append({"line": n, "error": r.error})
            if not r.ok:
                refused.append({"line": n, "reason": r.error})
    finally:
        store.close()
    _out(res)
    return 0


def cmd_stats(a, home: Path, agent: str) -> int:
    store, _tz = _open(home, create=False)
    if store is None:
        _out({"ok": True, "exists": False, "total": 0, "live": 0, "retracted": 0, "by_tier": {}, "by_source": {},
              "by_embedding_model": {}, "agents": [], "daily_log_days": 0, "daily_log_entries": 0, "digests": 0})
        return 0
    try:
        q = store.query
        out = {
            "ok": True, "exists": True,
            "total": q("SELECT count(*) n FROM memories")[0]["n"],
            "live": q("SELECT count(*) n FROM memories WHERE retracted_at IS NULL")[0]["n"],
            "retracted": q("SELECT count(*) n FROM memories WHERE retracted_at IS NOT NULL")[0]["n"],
            "by_tier": {r["tier"]: r["n"] for r in q("SELECT tier, count(*) n FROM memories WHERE retracted_at IS NULL"
                                                     " GROUP BY tier")},
            "by_source": {r["source"]: r["n"] for r in q("SELECT source, count(*) n FROM memories"
                                                         " WHERE retracted_at IS NULL GROUP BY source")},
            "by_embedding_model": {(r["m"] or ""): r["n"] for r in q(
                "SELECT embedding_model m, count(*) n FROM memories WHERE retracted_at IS NULL GROUP BY m")},
            "agents": [r["agent_id"] for r in q("SELECT DISTINCT agent_id FROM memories ORDER BY agent_id")],
            "daily_log_days": q("SELECT count(DISTINCT date) n FROM daily_logs")[0]["n"],
            "daily_log_entries": q("SELECT count(*) n FROM daily_logs WHERE kind = 'entry'")[0]["n"],
            "digests": q("SELECT count(*) n FROM daily_logs WHERE kind = 'digest'")[0]["n"],
        }
    finally:
        store.close()
    _out(out)
    return 0


def cmd_list(a, home: Path, agent: str) -> int:
    store, tz = _open(home, create=False)
    if store is None:
        _out({"ok": True, "rows": []})
        return 0
    try:
        rows = store.list_memories(agent, tier=a.tier, limit=max(1, min(500, a.limit)), offset=max(0, a.offset))
        out = [_row(r, tz) for r in rows]
    finally:
        store.close()
    _out({"ok": True, "rows": out})
    return 0


def cmd_daily(a, home: Path, agent: str) -> int:
    store, tz = _open(home, create=False)
    if store is None:
        _out({"ok": True, "date": a.date, "entries": [], "digests": []})
        return 0
    try:
        day = store.validate_log_date(a.date) if a.date else store.today()
        logs = store.daily_log(agent, day)
    except ValueError as e:
        raise CliError(str(e)) from None
    finally:
        store.close()
    _out({"ok": True, "date": day,
          "entries": [{"id": r["id"], "time": _fmt(r["created_at"], tz)[11:], "content": r["content"]}
                      for r in logs if r["kind"] == "entry"],
          "digests": [{"id": r["id"], "content": r["content"]} for r in logs if r["kind"] == "digest"]})
    return 0


def cmd_snapshot(a, home: Path, agent: str) -> int:
    out = _abs(a.out, "--out")
    if out.exists():
        raise CliError("refusing to overwrite an existing file")
    if not db_path(home).exists():
        raise CliError("no memory database under this home")
    out.parent.mkdir(parents=True, exist_ok=True)
    store, _tz = _open(home, create=False)
    try:
        # One read transaction: a consistent copy even while other processes write (WAL).
        with store._lock:  # noqa: SLF001 - the store's own connection lock
            store.conn.execute("VACUUM INTO ?", (str(out),))
    finally:
        store.close()
    _out({"ok": True, "out": str(out), "bytes": out.stat().st_size})
    return 0


def cmd_forget(a, home: Path, agent: str) -> int:
    if not _SHARE.fullmatch(a.author):
        raise CliError("--author must be a share")
    store, _tz = _open(home, create=False)
    if store is None:
        raise CliError("no memory database under this home")
    try:
        if a.all:
            _out({"ok": True, "forgotten": store.retract_author(agent, a.author)})
            return 0
        if a.log is not None:
            outcome = store.retract_log(a.log, agent, a.author)
        else:
            outcome = store.retract(a.memory, agent, a.author)
    finally:
        store.close()
    if outcome not in ("retracted", "already_retracted"):
        raise CliError(outcome)
    _out({"ok": True, "forgotten": 1 if outcome == "retracted" else 0})
    return 0


def cmd_changes(a, home: Path, agent: str) -> int:
    out = _abs(a.out, "--out")
    if a.since < 0:
        raise CliError("--since must be 0 or more")
    store, _tz = _open(home, create=False)
    if store is None:
        out.write_text("", encoding="utf-8")
        _out({"ok": True, "exists": False, "count": 0, "seq": a.since, "head": 0, "more": False})
        return 0
    try:
        r = syncmod.changes(store, a.since, a.origin, a.limit)
        db_id = store.meta_get("db_id")
    except ValueError as e:
        raise CliError(str(e)) from None
    finally:
        store.close()
    tmp = out.with_name(out.name + ".tmp")
    tmp.write_text("".join(json.dumps(i, ensure_ascii=False) + "\n" for i in r["items"]), encoding="utf-8")
    tmp.replace(out)
    _out({"ok": True, "exists": True, "count": len(r["items"]), "seq": r["seq"], "head": r["head"], "more": r["more"],
          "db_id": db_id})
    return 0


def cmd_apply(a, home: Path, agent: str) -> int:
    src = _abs(a.jsonl, "--jsonl")
    items = []
    # \n only, as in cmd_import: a text can hold the other line breaks.
    for line in src.read_text(encoding="utf-8").split("\n"):
        if not line.strip():
            continue
        try:
            items.append(json.loads(line))
        except ValueError:
            items.append(None)  # counted as an error by apply
    store, _tz = _open(home, create=True)
    try:
        r = syncmod.apply(store, items, a.self)
    except ValueError as e:
        raise CliError(str(e)) from None
    finally:
        store.close()
    _out({"ok": True, **r})
    return 0


MEM_FILES = ("MEMORY.md", "USER.md")


def cmd_memfile(a, home: Path, agent: str) -> int:
    if a.name not in MEM_FILES:
        raise CliError("--name must be MEMORY.md or USER.md")
    text = _abs(a.text_file, "--text-file").read_bytes()
    d = home / "memories"
    d.mkdir(parents=True, exist_ok=True)
    path = d / a.name
    import fcntl  # noqa: PLC0415 - POSIX only, as both machines are

    with open(d / f"{a.name}.lock", "a+") as lock:
        fcntl.flock(lock.fileno(), fcntl.LOCK_EX)
        try:
            try:
                cur = path.read_bytes()
            except FileNotFoundError:
                cur = b""
            sha = hashlib.sha256(cur).hexdigest()
            if sha != a.expect_sha256:
                _out({"ok": False, "error": "changed", "sha256": sha})
                return 1
            if cur != text:
                tmp = d / f".mem_sync_{os.getpid()}.tmp"
                tmp.write_bytes(text)
                os.chmod(tmp, 0o600)
                os.replace(tmp, path)
        finally:
            fcntl.flock(lock.fileno(), fcntl.LOCK_UN)
    _out({"ok": True, "sha256": hashlib.sha256(text).hexdigest()})
    return 0


def cmd_jobs(a, home: Path, agent: str) -> int:
    if a.off_until < 0:
        raise CliError("--off-until must be 0 or more")
    store, _tz = _open(home, create=False)
    if store is None:
        _out({"ok": True, "exists": False})
        return 0
    try:
        store.meta_set(syncmod.DAILY_OFF_META, str(a.off_until))
    finally:
        store.close()
    _out({"ok": True, "exists": True})
    return 0


COMMANDS = {"save": cmd_save, "import": cmd_import, "stats": cmd_stats, "list": cmd_list, "daily": cmd_daily,
            "forget": cmd_forget, "snapshot": cmd_snapshot, "changes": cmd_changes, "apply": cmd_apply, "jobs": cmd_jobs,
            "memfile": cmd_memfile}


def parser() -> argparse.ArgumentParser:
    ap = argparse.ArgumentParser(prog="nisso_memory")
    sub = ap.add_subparsers(dest="cmd", required=True)

    def add(name: str) -> argparse.ArgumentParser:
        p = sub.add_parser(name)
        p.add_argument("--home", required=True)
        p.add_argument("--agent")
        return p
    p = add("save")
    p.add_argument("--tier", default="warm", choices=list(TIERS))
    p.add_argument("--keywords")
    p.add_argument("--source", default="app", choices=list(CLI_SOURCES))
    p.add_argument("--allow-duplicate", action="store_true")
    p = add("import")
    p.add_argument("--jsonl", required=True)
    p.add_argument("--exact-duplicates", action="store_true")
    add("stats")
    p = add("list")
    p.add_argument("--limit", type=int, default=50)
    p.add_argument("--offset", type=int, default=0)
    p.add_argument("--tier", choices=list(TIERS))
    add("daily").add_argument("--date")
    p = add("forget")
    p.add_argument("--author", required=True)
    which = p.add_mutually_exclusive_group(required=True)
    which.add_argument("--memory", type=int)
    which.add_argument("--log", type=int)
    which.add_argument("--all", action="store_true")
    add("snapshot").add_argument("--out", required=True)
    p = add("changes")
    p.add_argument("--since", type=int, default=0)
    p.add_argument("--origin", required=True)
    p.add_argument("--out", required=True)
    p.add_argument("--limit", type=int, default=500)
    p = add("apply")
    p.add_argument("--jsonl", required=True)
    p.add_argument("--self", required=True)
    add("jobs").add_argument("--off-until", type=int, required=True)
    p = add("memfile")
    p.add_argument("--name", required=True)
    p.add_argument("--text-file", required=True)
    p.add_argument("--expect-sha256", required=True)
    return ap


def main(argv: list[str] | None = None) -> int:
    if argv and argv[0] == "bridge":
        from .llm_bridge import main as bridge_main  # noqa: PLC0415 - only the bridge needs http.server

        return bridge_main(argv[1:])
    ap = parser()
    try:
        a = ap.parse_args(argv)
    except SystemExit as e:  # argparse printed help (code 0) or usage (code 2)
        if not e.code:
            return 0
        _out({"ok": False, "error": "bad arguments"})
        return 1
    try:
        home = _abs(a.home, "--home")
        agent = cfgmod.agent_id_for(home, a.agent)
        return COMMANDS[a.cmd](a, home, agent)
    except CliError as e:
        _out({"ok": False, "error": str(e)})
        return 1
    except (sqlite3.Error, OSError) as e:
        _out({"ok": False, "error": f"{type(e).__name__}: {e}"})
        return 1

