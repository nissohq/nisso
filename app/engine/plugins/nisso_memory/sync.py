"""Two-machine memory replication (spec 2026-12-12 §7): the rows this machine changed, and applying the other's.

The app never writes the SQLite file itself: it reads ``changes`` and hands the other machine's rows to ``apply``,
both through the CLI, so the write guards stay here.

- Every ``memories`` and ``daily_logs`` row has a stable ``uid`` and the ``origin`` machine (store.py, schema 3).
- ``sync_seq`` is the local change counter of a row's last change made HERE (insert, edit, retraction, vector).
  ``changes --since N`` lists the rows above N; rows ``apply`` writes get none, so they are never sent back.
- Merge rules, the same on both machines and on the hub (core/sync/memory-store.ts):
  - a retraction wins: ``retracted_at`` is set once and never cleared;
  - an edit is "last save wins" by its time (``updated_at``, else ``created_at``; the app converts times between the
    machines' clocks); a tie keeps the larger text, so both sides pick the same; the old text goes to
    ``memory_versions``;
  - a vector is taken only for the same text, and only where the row has none.
- Guards on apply: a new row of the other machine that repeats a live row of this one (guards.find_duplicates) is
  the same fact learned twice while apart; an imported row only repeats one with the same text. The later copy
  (created_at, then uid) is retracted, as a change of this machine, so the other one sees it too and both end with
  one live row.
- A daily digest already written for that day (the claim travels with the rows, §7.2): the earlier digest stays.

Standalone: imports nothing from the engine.
"""

from __future__ import annotations

import base64
import json
import re
import sqlite3
from typing import Any, Iterable

from . import guards
from .store import (DAILY_LOG_MIRROR_TIER, LOG_KINDS, SOURCES, SYNC_APPLYING_META, SYNC_SEQ_META, TIERS, Store,
                    normalize_keywords)

ITEM_MEMORY = "memory"
ITEM_LOG = "log"
DAILY_OFF_META = "daily_off_until"
MAX_LIMIT = 2000
_UID = re.compile(r"^[A-Za-z0-9_-]{8,64}$")
_ORIGIN = re.compile(r"^[A-Za-z0-9_.:-]{1,80}$")
_DATE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
MAX_TEXT = 64 * 1024
MAX_VECTOR = 64 * 1024


def head(store: Store) -> int:
    v = store.meta_get(SYNC_SEQ_META)
    return int(v) if v is not None else 0


def _edit_time(r: Any) -> int:
    return int(r["updated_at"] if r["updated_at"] is not None else r["created_at"])


def _uids_of(store: Store, ids_json: str | None) -> list[str]:
    try:
        ids = [int(i) for i in json.loads(ids_json or "[]")]
    except (ValueError, TypeError):
        return []
    if not ids:
        return []
    marks = ",".join("?" * len(ids))
    return [r["uid"] for r in store.query(f"SELECT uid FROM memories WHERE id IN ({marks}) ORDER BY id", ids)]


def _memory_item(store: Store, r: sqlite3.Row) -> dict:
    log = store.query("SELECT l.uid FROM daily_log_memory k JOIN daily_logs l ON l.id = k.daily_log_id"
                      " WHERE k.memory_id = ?", (r["id"],))
    return {"t": ITEM_MEMORY, "uid": r["uid"], "origin": r["origin"], "agent_id": r["agent_id"],
            "content": r["content"], "tier": r["tier"], "keywords": r["keywords"], "source": r["source"],
            "author": r["author"], "created_at": r["created_at"], "updated_at": r["updated_at"],
            "retracted_at": r["retracted_at"], "supersedes": _uids_of(store, r["supersedes"]),
            "embedding": base64.b64encode(r["embedding"]).decode("ascii") if r["embedding"] is not None else None,
            "embedding_model": r["embedding_model"], "log_uid": log[0]["uid"] if log else None,
            "seq": r["sync_seq"]}


def _log_item(r: sqlite3.Row) -> dict:
    return {"t": ITEM_LOG, "uid": r["uid"], "origin": r["origin"], "agent_id": r["agent_id"], "date": r["date"],
            "content": r["content"], "kind": r["kind"], "created_at": r["created_at"], "author": r["author"],
            "seq": r["sync_seq"]}


def changes(store: Store, since: int, origin: str, limit: int = 500) -> dict:
    """This machine's changes after ``since``, oldest first, at most ``limit``. Rows made here are stamped with
    ``origin`` (this machine's id) on their first trip. ``seq`` is where the next call starts."""
    if not _ORIGIN.match(origin or ""):
        raise ValueError("bad origin")
    limit = max(1, min(MAX_LIMIT, int(limit)))
    with store.tx() as c:
        # Not a column the change triggers watch: stamping it is not a change.
        c.execute("UPDATE memories SET origin = ? WHERE origin IS NULL", (origin,))
        c.execute("UPDATE daily_logs SET origin = ? WHERE origin IS NULL", (origin,))
        rows = c.execute(
            "SELECT 'log' AS t, id, sync_seq FROM daily_logs WHERE sync_seq > ?"
            " UNION ALL SELECT 'memory' AS t, id, sync_seq FROM memories WHERE sync_seq > ?"
            " ORDER BY sync_seq LIMIT ?", (since, since, limit + 1)).fetchall()
        more = len(rows) > limit
        rows = rows[:limit]
        items = []
        for r in rows:
            if r["t"] == ITEM_LOG:
                items.append(_log_item(c.execute("SELECT * FROM daily_logs WHERE id = ?", (r["id"],)).fetchone()))
            else:
                items.append(_memory_item(store, c.execute("SELECT * FROM memories WHERE id = ?", (r["id"],)).fetchone()))
        seq = rows[-1]["sync_seq"] if rows else since
    return {"items": items, "seq": int(seq), "more": more, "head": head(store)}


# -- apply -------------------------------------------------------------------------------------------------------

class BadItem(ValueError):
    pass


def _int(v: Any, what: str, *, nullable: bool = False) -> int | None:
    if v is None and nullable:
        return None
    if not isinstance(v, int) or isinstance(v, bool) or v < 0:
        raise BadItem(f"{what} must be unix seconds")
    return v


def _text(v: Any, what: str, *, nullable: bool = False) -> str | None:
    if v is None and nullable:
        return None
    if not isinstance(v, str) or len(v) > MAX_TEXT or (not nullable and not v.strip()):
        raise BadItem(f"bad {what}")
    return v


def _common(it: dict) -> None:
    if not isinstance(it.get("uid"), str) or not _UID.match(it["uid"]):
        raise BadItem("bad uid")
    if not isinstance(it.get("origin"), str) or not _ORIGIN.match(it["origin"]):
        raise BadItem("bad origin")
    _text(it.get("agent_id"), "agent_id")
    _text(it.get("content"), "content")
    _int(it.get("created_at"), "created_at")
    _text(it.get("author"), "author", nullable=True)


def _check_memory(it: dict) -> None:
    _common(it)
    if it.get("tier") not in TIERS:
        raise BadItem("bad tier")
    if it.get("source") not in SOURCES:
        raise BadItem("bad source")
    _text(it.get("keywords"), "keywords", nullable=True)
    _int(it.get("updated_at"), "updated_at", nullable=True)
    _int(it.get("retracted_at"), "retracted_at", nullable=True)
    emb = it.get("embedding")
    if emb is not None and (not isinstance(emb, str) or len(emb) > MAX_VECTOR * 2):
        raise BadItem("bad embedding")
    _text(it.get("embedding_model"), "embedding_model", nullable=True)
    sup = it.get("supersedes") or []
    if not isinstance(sup, list) or len(sup) > guards.MAX_SUPERSEDES or not all(isinstance(u, str) for u in sup):
        raise BadItem("bad supersedes")


def _check_log(it: dict) -> None:
    _common(it)
    if not isinstance(it.get("date"), str) or not _DATE.match(it["date"]):
        raise BadItem("bad date")
    if it.get("kind") not in LOG_KINDS:
        raise BadItem("bad kind")


def _vector(it: dict) -> bytes | None:
    if it.get("embedding") is None or not it.get("embedding_model"):
        return None
    try:
        return base64.b64decode(it["embedding"], validate=True)
    except ValueError:
        return None


def _link(c: sqlite3.Connection, log_uid: str | None, memory_uid: str | None) -> None:
    if not log_uid or not memory_uid:
        return
    log = c.execute("SELECT id FROM daily_logs WHERE uid = ?", (log_uid,)).fetchone()
    mem = c.execute("SELECT id FROM memories WHERE uid = ?", (memory_uid,)).fetchone()
    if log and mem:
        c.execute("INSERT OR IGNORE INTO daily_log_memory(daily_log_id, memory_id) VALUES (?, ?)", (log[0], mem[0]))


def _local_ids(c: sqlite3.Connection, uids: Iterable[str]) -> list[int]:
    out = []
    for u in uids:
        r = c.execute("SELECT id FROM memories WHERE uid = ?", (u,)).fetchone()
        if r:
            out.append(int(r[0]))
    return out


def _apply_log(store: Store, c: sqlite3.Connection, it: dict, res: dict) -> None:
    if c.execute("SELECT 1 FROM daily_logs WHERE uid = ?", (it["uid"],)).fetchone():
        res["unchanged"] += 1
        return
    if it["kind"] == "digest":
        # One digest per day: the earlier one stays on both machines; the claim keeps this machine from writing one.
        c.execute("INSERT OR IGNORE INTO meta(key, value) VALUES (?, ?)",
                  (f"digest:{it['agent_id']}:{it['date']}", str(store.now())))
        mine = c.execute("SELECT id, created_at, uid FROM daily_logs WHERE agent_id = ? AND date = ? AND kind = 'digest'",
                         (it["agent_id"], it["date"])).fetchall()
        if any((m["created_at"], m["uid"]) < (it["created_at"], it["uid"]) for m in mine):
            res["skipped"] += 1
            return
        for m in mine:
            c.execute("DELETE FROM daily_logs WHERE id = ?", (m["id"],))
            res["replaced"] += 1
    c.execute("INSERT INTO daily_logs(agent_id, date, content, kind, created_at, author, uid, origin)"
              " VALUES (?,?,?,?,?,?,?,?)",
              (it["agent_id"], it["date"], it["content"].strip(), it["kind"], it["created_at"], it.get("author"),
               it["uid"], it["origin"]))
    res["applied"] += 1


def _apply_memory(store: Store, c: sqlite3.Connection, it: dict, self_origin: str, res: dict,
                  later: list[int]) -> None:
    now = store.now()
    cur = c.execute("SELECT * FROM memories WHERE uid = ?", (it["uid"],)).fetchone()
    content = it["content"].strip()
    kw = normalize_keywords(it.get("keywords"))
    vec = _vector(it)
    sup = _local_ids(c, it.get("supersedes") or [])
    if cur is None:
        c.execute(
            "INSERT INTO memories(agent_id, content, tier, keywords, source, created_at, updated_at, accessed_at,"
            " retracted_at, supersedes, embedding, embedding_model, author, uid, origin)"
            " VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (it["agent_id"], content, it["tier"], kw, it["source"], it["created_at"], it.get("updated_at"),
             it.get("updated_at") or it["created_at"], it.get("retracted_at"), json.dumps(sup) if sup else None,
             vec, it.get("embedding_model") if vec is not None else None, it.get("author"), it["uid"],
             it["origin"]))
        _link(c, it.get("log_uid"), it["uid"])
        res["applied"] += 1
        new = c.execute("SELECT * FROM memories WHERE uid = ?", (it["uid"],)).fetchone()
        if it.get("retracted_at") is None and it["source"] != "daily_log":
            _dedup(store, c, new, self_origin, later)
        return
    changed = False
    mine = (_edit_time(cur), cur["content"])
    theirs = (it.get("updated_at") if it.get("updated_at") is not None else it["created_at"], content)
    if theirs > mine and (content, it["tier"], kw) != (cur["content"], cur["tier"], cur["keywords"]):
        store._snapshot(c, cur, "update", now)  # noqa: SLF001 - the store's own version log
        text_changed = content != cur["content"] or kw != cur["keywords"]
        keep_vec = not text_changed and vec is None
        c.execute("UPDATE memories SET content = ?, tier = ?, keywords = ?, updated_at = ?, supersedes = ?,"
                  " embedding = ?, embedding_model = ? WHERE id = ?",
                  (content, it["tier"], kw, theirs[0], json.dumps(sup) if sup else cur["supersedes"],
                   cur["embedding"] if keep_vec else vec,
                   cur["embedding_model"] if keep_vec else (it.get("embedding_model") if vec is not None else None),
                   cur["id"]))
        changed = True
    elif vec is not None and cur["embedding"] is None and content == cur["content"] and kw == cur["keywords"]:
        c.execute("UPDATE memories SET embedding = ?, embedding_model = ? WHERE id = ?",
                  (vec, it["embedding_model"], cur["id"]))
        changed = True
    if it.get("retracted_at") is not None and cur["retracted_at"] is None:
        row = c.execute("SELECT * FROM memories WHERE id = ?", (cur["id"],)).fetchone()
        store._snapshot(c, row, "delete", now)  # noqa: SLF001
        c.execute("UPDATE memories SET retracted_at = ? WHERE id = ?", (it["retracted_at"], cur["id"]))
        changed = True
    _link(c, it.get("log_uid"), it["uid"])
    res["applied" if changed else "unchanged"] += 1


def _dedup(store: Store, c: sqlite3.Connection, new: sqlite3.Row, self_origin: str, later: list[int]) -> None:
    """The other machine's new row against this machine's live rows of the same agent (§7.2): the later copy of a
    repeated fact is retracted (``later``, done as this machine's change once the apply's own writes are over)."""
    recent = [r for r in store.recent_live(new["agent_id"], guards.DEDUP_RECENT_LIMIT)
              if r["id"] != new["id"] and (r["origin"] or self_origin) != new["origin"] and r["source"] != "daily_log"]
    seen = {r["id"] for r in recent}
    verbatim = [r for r in store.recent_live(new["agent_id"], 3, new["content"])
                if r["id"] != new["id"] and r["id"] not in seen and (r["origin"] or self_origin) != new["origin"]]
    dups = guards.find_duplicates(new["content"], recent + verbatim)
    rows = {r["id"]: r for r in recent + verbatim}
    # As in the import itself: an imported fact must not be lost for one that differs from it by a date.
    dups = [d for d in dups if d["match"] == "exact" or "import" not in (new["source"], rows[d["id"]]["source"])]
    if not dups:
        return
    group = [new] + [rows[d["id"]] for d in dups if d["id"] in rows]
    keep = min(group, key=lambda r: (r["created_at"], r["uid"]))
    for r in group:
        if r["id"] != keep["id"] and r["id"] not in later:
            later.append(r["id"])


def apply(store: Store, items: list[Any], self_origin: str) -> dict:
    """Apply the other machine's rows (logs first, so a log's searchable copy finds its log). One transaction; an
    item that does not validate is counted and skipped, never applied in part."""
    if not _ORIGIN.match(self_origin or ""):
        raise ValueError("bad origin")
    res = {"applied": 0, "unchanged": 0, "skipped": 0, "replaced": 0, "retracted": 0, "errors": []}
    logs, mems = [], []
    for n, it in enumerate(items):
        try:
            if not isinstance(it, dict):
                raise BadItem("not an object")
            if it.get("t") == ITEM_LOG:
                _check_log(it)
                logs.append(it)
            elif it.get("t") == ITEM_MEMORY:
                _check_memory(it)
                mems.append(it)
            else:
                raise BadItem("unknown item")
        except BadItem as e:
            res["errors"].append({"item": n, "error": str(e)})
    later: list[int] = []
    with store.tx() as c:
        c.execute("INSERT OR REPLACE INTO meta(key, value) VALUES (?, '1')", (SYNC_APPLYING_META,))
        try:
            for it in logs:
                _apply_log(store, c, it, res)
            for it in mems:
                _apply_memory(store, c, it, self_origin, res, later)
        finally:
            c.execute("DELETE FROM meta WHERE key = ?", (SYNC_APPLYING_META,))
        # This machine's own change: it travels back, so the other machine retracts the same copy.
        now = store.now()
        for mid in later:
            row = c.execute("SELECT * FROM memories WHERE id = ? AND retracted_at IS NULL", (mid,)).fetchone()
            if row is None:
                continue
            store._snapshot(c, row, "delete", now)  # noqa: SLF001
            c.execute("UPDATE memories SET retracted_at = ? WHERE id = ?", (now, mid))
            res["retracted"] += 1
    return res


def daily_jobs_off(store: Store, now: int) -> bool:
    """The digest and cooling run on the VPS once one is paired (§7.2): the Mac's app keeps this set while the VPS
    answers, and the jobs run here again 24 hours after it last did."""
    v = store.meta_get(DAILY_OFF_META)
    try:
        return v is not None and int(v) > now
    except ValueError:
        return False


__all__ = ["changes", "apply", "head", "daily_jobs_off", "DAILY_OFF_META", "DAILY_LOG_MIRROR_TIER"]
