"""The conversations of an OpenClaw agent: from its database, and from the transcript files of older versions."""

from __future__ import annotations

import contextlib
import hashlib
import json
import os
import re
import sqlite3
import time
from collections import deque
from collections.abc import Iterator
from compression import zstd
from dataclasses import dataclass, replace
from datetime import datetime
from pathlib import Path
from typing import Any

from import_shared import AUTOMATIC, DAY, Refused, copy_database, json_line, part_of, query_source, read_text, time_or_zero
from openclaw_settings import load_json5

_SCHEMA = 38  # PRAGMA user_version of OpenClaw 2026.11.6. A newer one is read too while it has what is asked for.
SESSION_ID = re.compile(r"[A-Za-z0-9_.:-]{1,200}")  # what the app takes
# `<id>.jsonl`, and the earlier conversations of a chat that was started over. Deleted ones have `.deleted.`.
_TRANSCRIPT = re.compile(r"(.+?)\.jsonl(?:\.reset\.[^/]+)?")
_NO_TRANSCRIPT = re.compile(r"\.trajectory$|\.checkpoint\.")


@dataclass(frozen=True)
class SessionRow:
    id: str
    key: str  # what it has in the source: its id in the database, or its file
    source: str
    started: float
    last_active: float
    ended: float = 0.0
    title: str | None = None
    archived: bool = False
    pinned: bool = False
    file: Path | None = None
    moved: bool = False  # to cold storage: its text is not in the database


def has_transcripts(folder: Path) -> bool:
    return folder.is_dir() and any(_transcript_id(f) for f in folder.iterdir())


def _transcript_id(file: Path) -> str | None:
    """The conversation's id in the file's name."""
    m = _TRANSCRIPT.fullmatch(file.name)
    return m[1] if m and not _NO_TRANSCRIPT.search(m[1]) and file.is_file() else None


def _all_rows(agent: str, folder: Path, read_database) -> tuple[list[SessionRow], str | None]:
    """The files are read also when the database cannot be; then with the code of what is wrong with it."""
    rows, error = [], None
    try:
        rows = read_database()
    except ImportError:
        raise
    except Refused as e:
        error = e.code
    except Exception:  # noqa: BLE001 - any type can stand in a damaged database
        error = "unreadable"
    try:
        rows += _file_rows(folder, {r.key for r in rows})
    except OSError:
        error = error or "unreadable"
    return _named(agent, rows), error


def count_sessions(agent: str, db: Path, folder: Path, work: Path) -> tuple[dict[str, int], str | None]:
    rows, error = _all_rows(agent, folder, lambda: query_source(db, work, _database_rows) if db.exists() else [])
    people = [r for r in rows if r.source not in AUTOMATIC]
    recent = [r for r in people if r.last_active >= time.time() - 90 * DAY and not r.moved]
    return {"people": len(people), "automatic": len(rows) - len(people), "people_90d": len(recent)}, error


def export_sessions(agent: str, db: Path, folder: Path, work: Path, out: Path, since: float | None, automatic: bool) -> dict:
    done: dict[str, Any] = {"sessions": 0, "messages": 0, "failed": []}
    copy = work / "agent.sqlite"

    def read_database() -> list[SessionRow]:
        if not db.exists():
            return []
        copy_database(db, copy)
        with contextlib.closing(sqlite3.connect(copy)) as conn:
            return _database_rows(conn)

    rows, error = _all_rows(agent, folder, read_database)
    if error and not rows:
        raise Refused(error)
    if error:
        done["sessions_error"] = error
    part = part_of(out)
    try:
        with contextlib.closing(sqlite3.connect(copy)) as conn, open(part, "w", encoding="ascii") as f:
            for row in rows:
                if (row.source in AUTOMATIC and not automatic) or (since is not None and row.last_active < since):
                    continue
                try:
                    events, bad = (_file_events(row.file) if row.file else _database_events(conn, row))
                    session = _session(row, events, bad)
                    line = json_line(session)
                except Exception:  # noqa: BLE001 - one damaged conversation must not stop the others
                    done["failed"].append(row.id)
                    continue
                f.write(line + "\n")
                done["sessions"] += 1
                done["messages"] += len(session["messages"])
        os.replace(part, out)
    finally:
        part.unlink(missing_ok=True)
    return done


def _named(agent: str, rows: list[SessionRow]) -> list[SessionRow]:
    """Oldest first, each with an id of its own that the app takes and that is the same at every run."""
    used: set[str] = set()
    out = []
    for row in rows:
        wanted = f"openclaw-{agent}-{row.id}"
        if not SESSION_ID.fullmatch(wanted):
            wanted = f"{re.sub(r'[^A-Za-z0-9_.:-]', '_', wanted)[:180]}-{hashlib.sha256(row.id.encode()).hexdigest()[:12]}"
        name, n = wanted, 1
        while name in used:
            n += 1
            name = f"{wanted}-{n}"
        used.add(name)
        out.append(replace(row, id=name))
    return sorted(out, key=lambda r: (r.started, r.id))


def _source(key: Any) -> str:
    """By the key of the chat: `agent:main:subagent:…`, `agent:main:cron:…`, older `cron:…`."""
    parts = key.split(":") if isinstance(key, str) else []
    if "subagent" in parts[:-1]:
        return "subagent"
    return "cron" if parts[:1] == ["cron"] or parts[2:3] == ["cron"] else "openclaw"


def _seconds(ms: Any) -> float:
    return time_or_zero(ms / 1000) if isinstance(ms, (int, float)) else 0.0


def _title(*names: Any) -> str | None:
    return next((n for n in names if isinstance(n, str) and n.strip()), None)


# --- the database


def _columns(conn: sqlite3.Connection, table: str) -> set[str]:
    return {r[1] for r in conn.execute(f"PRAGMA table_info({table})")}


def _database_rows(conn: sqlite3.Connection) -> list[SessionRow]:
    events = _columns(conn, "transcript_events")
    windows = "session_windows" if _columns(conn, "session_windows") else "sessions"
    has = _columns(conn, windows)
    if not ({"session_id", "seq"} <= events and "session_id" in has):
        if int(conn.execute("PRAGMA user_version").fetchone()[0]) > _SCHEMA:
            raise Refused("newer_schema")
        if events or has:
            raise Refused("unreadable")
        return []  # it only holds sign-ins: the conversations are still in files
    nodes = _columns(conn, "session_nodes")
    joined = {"session_key"} <= nodes & has

    def column(table: str, name: str) -> str:
        return f"{table}.{name}" if name in (has if table == "w" else nodes if joined else ()) else "NULL"

    fields = ", ".join([
        *(column("w", c) for c in ("session_id", "session_key", "created_at", "updated_at", "started_at", "ended_at", "display_name")),
        *(column("n", c) for c in ("label", "display_name", "archived_at", "pinned_at")),
        # Its newest event, from the index on (session_id, seq): no text is read.
        "(SELECT created_at FROM transcript_events e WHERE e.session_id = w.session_id ORDER BY seq DESC LIMIT 1)"
        if "created_at" in events else "NULL",
        "(SELECT count(*) FROM (SELECT 1 FROM transcript_events e WHERE e.session_id = w.session_id LIMIT 2))",
    ])
    join = "LEFT JOIN session_nodes n ON n.session_key = w.session_key" if joined else ""
    cold = set()
    if "session_id" in _columns(conn, "session_transcript_cold_archives"):
        cold = {r[0] for r in conn.execute("SELECT session_id FROM session_transcript_cold_archives")}
    out = []
    for (sid, key, created, updated, started, ended, window_name, label, name, archived, pinned, newest, count) in conn.execute(
        f"SELECT {fields} FROM {windows} w {join}"
    ):
        moved = not count and sid in cold
        if count < 2 and not moved:  # the first event is only the header
            continue
        start = _seconds(started) or _seconds(created)
        last = max(start, _seconds(newest), _seconds(updated) if moved else 0.0)
        out.append(SessionRow(str(sid), sid, _source(key), start, last, _seconds(ended), _title(label, name, window_name),
                              bool(archived), bool(pinned), moved=moved))
    return out


def _database_events(conn: sqlite3.Connection, row: SessionRow) -> tuple[list[dict], int]:
    """The events, and how many are gone."""
    if row.moved:
        raise ValueError("in cold storage")
    fields = ", ".join(f"e.{c}" if c in _columns(conn, "transcript_events") else "NULL" for c in ("event_json", "event_zstd"))
    if {"session_id", "active_position", "event_seq"} <= _columns(conn, "session_transcript_active_events"):
        active = conn.execute(
            f"SELECT e.seq, {fields} FROM session_transcript_active_events a LEFT JOIN transcript_events e"
            " ON e.session_id = a.session_id AND e.seq = a.event_seq WHERE a.session_id = ? ORDER BY a.active_position", (row.key,)).fetchall()
        events = [_event(*r) for seq, *r in active if seq is not None]
        if events:
            return events, len(active) - len(events)
    every = conn.execute(f"SELECT {fields} FROM transcript_events e WHERE e.session_id = ? ORDER BY e.seq", (row.key,))
    return active_branch([_event(*r) for r in every]), 0


def _event(text: str | None, packed: bytes | None) -> dict:
    event = json.loads(zstd.decompress(packed) if text is None and packed is not None else text or "")
    if not isinstance(event, dict):
        raise ValueError("not an event")
    return event


# --- transcript files


def _lines(file: Path) -> Iterator[bytes]:
    with (zstd.open(file, "rb") if file.suffix == ".zst" else open(file, "rb")) as f:
        for line in f:
            if line.strip():
                yield line


def _file_rows(folder: Path, known: set[str]) -> list[SessionRow]:
    """The conversations in files that the database does not have."""
    if not folder.is_dir():
        return []
    chats: dict[str, tuple[str, dict]] = {}
    with contextlib.suppress(ValueError, OSError):  # only names and kinds stand there
        listed = load_json5(read_text(folder / "sessions.json") or "{}")
        for key, entry in listed.items() if isinstance(listed, dict) else ():
            if isinstance(entry, dict):
                chats[str(entry.get("sessionId"))] = (key, entry)
    out = []
    # A plain `<id>.jsonl` sorts before its `.reset.` files, so it keeps the id.
    for file in sorted(folder.iterdir()):
        sid = _transcript_id(file)
        if sid is None or sid in known:
            continue
        key, entry = chats.get(sid, ("", {}))
        out += _file_row(file, sid, key, entry)
    return out


def _file_row(file: Path, sid: str, key: str, entry: dict) -> list[SessionRow]:
    first, tail, count = b"", deque(maxlen=3), 0
    damaged = False
    try:
        for line in _lines(file):
            first = first or line
            tail.append(line)
            count += 1
    except (OSError, EOFError, zstd.ZstdError):
        damaged = True  # listed all the same, and named as failed when it is exported
    if count < 2 and not damaged:
        return []
    start = _line_time(first)
    last = max([start, *map(_line_time, tail)])
    if damaged:
        last = max(last, file.stat().st_mtime)
    return [SessionRow(sid, sid, _source(key), start or last, last, 0.0, _title(entry.get("label"), entry.get("displayName")),
                       bool(entry.get("archivedAt")), bool(entry.get("pinnedAt")), file)]


def _line_time(line: bytes) -> float:
    try:
        event = json.loads(line)
        return _when(event, event.get("message") if isinstance(event.get("message"), dict) else {})
    except (ValueError, AttributeError):
        return 0.0


def _file_events(file: Path) -> tuple[list[dict], int]:
    events, bad = [], 0
    for line in _lines(file):
        try:
            events.append(_event(line.decode(), None))
        except ValueError:  # a line that was cut off while it was written
            bad += 1
    return active_branch(events), bad


# --- what was said


def active_branch(events: list[dict]) -> list[dict]:
    """The events from the first one to the newest, without the branches that were given up. Not the header."""
    events = [e for e in events if e.get("type") != "session"]
    if not any("parentId" in e for e in events):
        return events
    nodes: dict[str, tuple[str | None, dict | None]] = {}
    leaf: str | None = None
    for i, e in enumerate(events):
        own = e["id"] if isinstance(e.get("id"), str) else f"\0{i}"
        parent = e.get("parentId", leaf)
        if parent is not None and (not isinstance(parent, str) or parent not in nodes):
            parent = leaf  # the line it names is lost
        if e.get("type") == "leaf":  # moves the end of the conversation to another event
            target = e.get("targetId")
            nodes[own] = (target if isinstance(target, str) and target in nodes else None, None)
        else:
            nodes[own] = (parent, e)
            if e.get("appendMode") == "side":
                continue
        leaf = own
    out: list[dict] = []
    seen: set[str] = set()
    while leaf is not None and leaf not in seen:
        seen.add(leaf)
        leaf, event = nodes[leaf]
        if event is not None:
            out.append(event)
    return out[::-1]


def _when(event: dict, message: dict) -> float:
    for value in (message.get("timestamp"), event.get("timestamp")):
        if isinstance(value, str):
            with contextlib.suppress(ValueError, OverflowError):
                value = datetime.fromisoformat(value).timestamp() * 1000
        if _seconds(value):
            return _seconds(value)
    return 0.0


def _session(row: SessionRow, events: list[dict], unmapped: int) -> dict:
    messages = []
    for event in events:
        if event.get("type") == "session":
            continue
        message, lost = _message(event)
        unmapped += lost
        if message is not None:
            messages.append(message)
    times = [m["timestamp"] for m in messages if m["timestamp"]]
    return {
        "id": row.id, "source": row.source, "title": row.title, "started_at": row.started or (times[0] if times else None),
        "ended_at": row.ended or None, "archived": row.archived, "pinned": row.pinned, "messages": messages, "_unmapped": unmapped,
    }


def _message(event: dict) -> tuple[dict | None, int]:
    """The engine's message for an event, and how many pieces of it have no place there."""
    m = event.get("message")
    if event.get("type") != "message" or not isinstance(m, dict):
        return None, 1
    role, parts = m.get("role"), m.get("content")
    if role not in ("user", "assistant", "toolResult", "tool") or (role == "user" and m.get("display") is False):
        return None, 1
    parts = parts if isinstance(parts, list) else [{"type": "text", "text": parts}]
    texts, thoughts, calls, lost = [], [], [], 0
    for p in parts:
        p = {"type": "text", "text": p} if isinstance(p, str) else p if isinstance(p, dict) else {}
        kind = p.get("type")
        if kind == "text" and isinstance(p.get("text"), str):
            texts.append(p["text"])
        elif role == "assistant" and kind == "thinking" and isinstance(p.get("thinking"), str):
            thoughts.append(p["thinking"])
        elif role == "assistant" and kind in ("toolCall", "toolUse", "functionCall") and isinstance(p.get("name"), str):
            given = p.get("arguments", p.get("input"))
            given = given if isinstance(given, str) else json.dumps({} if given is None else given, ensure_ascii=False)
            calls.append({"id": str(p.get("id") or ""), "type": "function", "function": {"name": p["name"], "arguments": given}})
        else:
            lost += 1
    out: dict[str, Any] = {"role": role, "content": "\n".join(texts), "timestamp": _when(event, m) or None}
    if role == "assistant":
        if not (texts or thoughts or calls):
            return None, max(lost, 1)
        out["finish_reason"] = "tool_calls" if calls else "stop"
        if thoughts:
            out["reasoning"] = "\n".join(thoughts)
        if calls:
            out["tool_calls"] = calls
    elif role != "user":
        call, tool = m.get("toolCallId"), m.get("toolName")
        out |= {"role": "tool", "tool_call_id": call if isinstance(call, str) else None, "tool_name": tool if isinstance(tool, str) else None}
    return out, lost
