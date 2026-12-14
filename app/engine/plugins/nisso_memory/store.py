# Ported from Marveen (https://github.com/Szotasz/marveen), MIT License,
# Copyright (c) 2026 Szotasz. See LICENSE-MARVEEN. Changes: Python sqlite3 port of the memory tables of src/db.ts; category->tier, BLOB embeddings, digest as a daily_logs row, an author per row.
"""SQLite store for nisso_memory: schema, migrations, WAL, CRUD.

Standalone: imports nothing from the engine. The DB lives under the HERMES_HOME it is given;
this module never resolves the user's home directory.
"""

from __future__ import annotations

import hashlib
import os
import re
import secrets
import sqlite3
import threading
import time
from contextlib import contextmanager
from datetime import date as _date, datetime
from pathlib import Path
from typing import Callable, Iterator, Literal
from zoneinfo import ZoneInfo

SCHEMA_VERSION = 3
BUSY_TIMEOUT_MS = 5000

TIERS = ("hot", "warm", "cold", "shared")
SOURCES = ("agent", "auto", "daily_log", "app", "import")

USE_KINDS = ("read", "search", "recall")
LOG_KINDS = ("entry", "digest")
# The same agent reaching for the same row the same way within this window is one use (Marveen).
MEMORY_USE_DEDUP_SECONDS = 600
# Tier of the searchable copy of a log entry: cold, so the hot list does not fill with diary lines.
DAILY_LOG_MIRROR_TIER = "cold"
# meta key: this database's id, which a share names. A bot's name can be used again by another bot.
DB_ID_META = "db_id"
# How long one memory or log entry of a guest's may be, keywords included.
MAX_GUEST_CHARS = 4000

RetractOutcome = Literal["retracted", "not_found", "not_owner", "already_retracted"]

_ANY = object()
_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_SAFE_USER = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.@-]{0,127}$")

_SCHEMA_V1 = [
    """CREATE TABLE memories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      agent_id TEXT NOT NULL,
      content TEXT NOT NULL,
      tier TEXT NOT NULL DEFAULT 'warm' CHECK (tier IN ('hot','warm','cold','shared')),
      keywords TEXT,
      source TEXT NOT NULL DEFAULT 'agent' CHECK (source IN ('agent','auto','daily_log','app','import')),
      created_at INTEGER NOT NULL,
      updated_at INTEGER,
      accessed_at INTEGER NOT NULL,
      retracted_at INTEGER,
      supersedes TEXT,
      embedding BLOB,
      embedding_model TEXT
    )""",
    """CREATE VIRTUAL TABLE memories_fts USING fts5(
      content, keywords, content='memories', content_rowid='id',
      tokenize = 'unicode61 remove_diacritics 2'
    )""",
    # Marveen's FTS sync triggers, over the content and keywords columns.
    """CREATE TRIGGER memories_ai AFTER INSERT ON memories BEGIN
      INSERT INTO memories_fts(rowid, content, keywords) VALUES (new.id, new.content, new.keywords);
    END""",
    """CREATE TRIGGER memories_ad AFTER DELETE ON memories BEGIN
      INSERT INTO memories_fts(memories_fts, rowid, content, keywords) VALUES('delete', old.id, old.content, old.keywords);
    END""",
    # Only a change of the indexed columns re-indexes (Marveen's fired on every UPDATE).
    """CREATE TRIGGER memories_au AFTER UPDATE OF content, keywords ON memories BEGIN
      INSERT INTO memories_fts(memories_fts, rowid, content, keywords) VALUES('delete', old.id, old.content, old.keywords);
      INSERT INTO memories_fts(rowid, content, keywords) VALUES (new.id, new.content, new.keywords);
    END""",
    "CREATE INDEX idx_memories_agent_tier ON memories(agent_id, tier)",
    "CREATE INDEX idx_memories_agent_created ON memories(agent_id, created_at)",
    "CREATE INDEX idx_memories_embedding_model ON memories(embedding_model)",
    """CREATE TABLE memory_versions (
      id INTEGER PRIMARY KEY,
      memory_id INTEGER NOT NULL,
      content TEXT NOT NULL,
      tier TEXT,
      keywords TEXT,
      operation TEXT NOT NULL CHECK (operation IN ('update','delete')),
      superseded_at INTEGER NOT NULL
    )""",
    "CREATE INDEX idx_memory_versions_mid ON memory_versions(memory_id, superseded_at)",
    """CREATE TABLE memory_uses (
      id INTEGER PRIMARY KEY,
      memory_id INTEGER NOT NULL,
      used_at INTEGER NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('read','search','recall')),
      agent_id TEXT
    )""",
    "CREATE INDEX idx_memory_uses_mid ON memory_uses(memory_id, used_at)",
    """CREATE TABLE daily_logs (
      id INTEGER PRIMARY KEY,
      agent_id TEXT NOT NULL,
      date TEXT NOT NULL,
      content TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'entry' CHECK (kind IN ('entry','digest')),
      created_at INTEGER NOT NULL
    )""",
    "CREATE INDEX idx_daily_logs_agent_date ON daily_logs(agent_id, date)",
    """CREATE TABLE daily_log_memory (
      daily_log_id INTEGER NOT NULL UNIQUE,
      memory_id INTEGER NOT NULL UNIQUE
    )""",
    "CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
]

# Who taught it: NULL is the owner's side, `share-<id>` a guest's share.
_SCHEMA_V2 = [
    "ALTER TABLE memories ADD COLUMN author TEXT",
    "ALTER TABLE daily_logs ADD COLUMN author TEXT",
]
# meta keys of the two-machine sync (spec 2026-12-12 §7.2): the local change counter, and the marker that an
# `apply` is writing (its writes are the other machine's, never sent back).
SYNC_SEQ_META = "sync_seq"
SYNC_APPLYING_META = "sync_applying"
_NOT_APPLYING = f"NOT EXISTS (SELECT 1 FROM meta WHERE key = '{SYNC_APPLYING_META}')"
_BUMP = (f"UPDATE meta SET value = CAST(value AS INTEGER) + 1 WHERE key = '{SYNC_SEQ_META}';"
         " UPDATE {table} SET sync_seq = (SELECT CAST(value AS INTEGER) FROM meta WHERE key = '" + SYNC_SEQ_META + "')"
         " WHERE id = NEW.id;")


def stable_uid(db_id: str, kind: str, row_id: int, created_at: int, agent_id: str) -> str:
    """The uid of a row written before uids existed: the same on every copy of one database (the VPS's seed is a
    snapshot of the Mac's), and different for rows two copies wrote under the same id after they parted."""
    return hashlib.sha256(f"{db_id}|{kind}|{row_id}|{created_at}|{agent_id}".encode()).hexdigest()[:32]


def _backfill_uids(c: sqlite3.Connection) -> None:
    # Only the owner's store gives a database its id (Store.__init__); a database without one still gets uids that
    # are the same on its copies.
    row = c.execute("SELECT value FROM meta WHERE key = ?", (DB_ID_META,)).fetchone()
    db_id = row[0] if row else ""
    seq = 0
    for table, kind in (("daily_logs", "l"), ("memories", "m")):
        for r in c.execute(f"SELECT id, created_at, agent_id FROM {table} ORDER BY id").fetchall():
            seq += 1
            c.execute(f"UPDATE {table} SET uid = ?, sync_seq = ? WHERE id = ?",
                      (stable_uid(db_id, kind, r[0], r[1], r[2]), seq, r[0]))
    c.execute("INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)", (SYNC_SEQ_META, str(seq)))


# Two-machine sync (spec 2026-12-12 §7.2): a stable uid and the creating machine per row, and `sync_seq`, the local
# change counter of the row's last change made here (NULL: written by `apply`, the other machine's).
_SCHEMA_V3 = [
    "ALTER TABLE memories ADD COLUMN uid TEXT",
    "ALTER TABLE memories ADD COLUMN origin TEXT",
    "ALTER TABLE memories ADD COLUMN sync_seq INTEGER",
    "ALTER TABLE daily_logs ADD COLUMN uid TEXT",
    "ALTER TABLE daily_logs ADD COLUMN origin TEXT",
    "ALTER TABLE daily_logs ADD COLUMN sync_seq INTEGER",
    _backfill_uids,
    "CREATE UNIQUE INDEX idx_memories_uid ON memories(uid)",
    "CREATE UNIQUE INDEX idx_daily_logs_uid ON daily_logs(uid)",
    "CREATE INDEX idx_memories_sync_seq ON memories(sync_seq)",
    "CREATE INDEX idx_daily_logs_sync_seq ON daily_logs(sync_seq)",
    "CREATE TRIGGER memories_uid AFTER INSERT ON memories WHEN NEW.uid IS NULL BEGIN"
    " UPDATE memories SET uid = lower(hex(randomblob(16))) WHERE id = NEW.id; END",
    "CREATE TRIGGER daily_logs_uid AFTER INSERT ON daily_logs WHEN NEW.uid IS NULL BEGIN"
    " UPDATE daily_logs SET uid = lower(hex(randomblob(16))) WHERE id = NEW.id; END",
    f"CREATE TRIGGER memories_sync_ai AFTER INSERT ON memories WHEN {_NOT_APPLYING} BEGIN "
    + _BUMP.format(table="memories") + " END",
    # What the other machine needs to see: text, tier, retraction, supersede links, the vector. Not reads.
    "CREATE TRIGGER memories_sync_au AFTER UPDATE OF content, tier, keywords, retracted_at, supersedes, embedding,"
    f" embedding_model ON memories WHEN {_NOT_APPLYING} BEGIN " + _BUMP.format(table="memories") + " END",
    f"CREATE TRIGGER daily_logs_sync_ai AFTER INSERT ON daily_logs WHEN {_NOT_APPLYING} BEGIN "
    + _BUMP.format(table="daily_logs") + " END",
]
_MIGRATIONS = (_SCHEMA_V1, _SCHEMA_V2, _SCHEMA_V3)


def db_path(hermes_home: str | os.PathLike, user: str | None = None) -> Path:
    """``<home>/nisso_memory/memory.db``; a per-user file would be ``users/<user>.db`` (unused for now)."""
    base = Path(hermes_home) / "nisso_memory"
    if user is None:
        return base / "memory.db"
    if not isinstance(user, str) or not _SAFE_USER.match(user) or ".." in user:
        raise ValueError(f"unsafe user id for a memory db path: {user!r}")
    return base / "users" / f"{user}.db"


def fts5_available() -> bool:
    """True when this Python's sqlite3 was built with FTS5."""
    try:
        c = sqlite3.connect(":memory:")
        try:
            c.execute("CREATE VIRTUAL TABLE t USING fts5(x, tokenize = 'unicode61 remove_diacritics 2')")
            return True
        finally:
            c.close()
    except sqlite3.Error:
        return False


class Store:
    """One connection to one memory DB. Safe to share between threads (writes serialise on a lock).

    ``author``: a share's store. All it writes is that author's, and it changes nobody else's rows.
    ``create=False``: only a database that is already there, and with a ``db_id`` only the one of that id.
    ``read_only``: SQLite refuses every write."""

    def __init__(self, path: Path, *, now: Callable[[], int] = lambda: int(time.time()), tz: str | None = None,
                 author: str | None = None, create: bool = True, read_only: bool = False,
                 db_id: str | None = None):
        self.path = Path(path)
        self.author = author
        self.now = now
        self.tz = ZoneInfo(tz or "UTC")
        self._lock = threading.RLock()
        from .search import VectorCache  # noqa: PLC0415 - search imports nothing from store

        self.vector_cache = VectorCache()
        if create:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            dirs = [self.path.parent] + ([self.path.parent.parent] if self.path.parent.name == "users" else [])
            for d in dirs:
                try:
                    os.chmod(d, 0o700)
                except OSError:
                    pass
        self.closed = False
        target = str(self.path) if create else f"{self.path.as_uri()}?mode={'ro' if read_only else 'rw'}"
        self.conn = sqlite3.connect(target, timeout=BUSY_TIMEOUT_MS / 1000, uri=not create,
                                    isolation_level=None, check_same_thread=False)
        try:
            self.conn.row_factory = sqlite3.Row
            self.conn.execute(f"PRAGMA busy_timeout = {BUSY_TIMEOUT_MS}")
            if not create and not 1 <= self.schema_version <= SCHEMA_VERSION:
                raise sqlite3.DatabaseError("not a memory database this plugin knows")
            if db_id is not None and self.meta_get(DB_ID_META) != db_id:
                raise sqlite3.DatabaseError("another memory database than the one that was shared")
            if not read_only:
                self.conn.execute("PRAGMA journal_mode = WAL")
                self.conn.execute("PRAGMA synchronous = NORMAL")
                self.conn.execute("PRAGMA foreign_keys = ON")
                self._migrate()
                if create and author is None and self.meta_get(DB_ID_META) is None:
                    with self.tx() as c:
                        c.execute("INSERT OR IGNORE INTO meta(key, value) VALUES (?, ?)",
                                  (DB_ID_META, secrets.token_hex(16)))
            self._file = self._file_there()
        except BaseException:
            self.conn.close()
            raise

    # -- plumbing -----------------------------------------------------------

    def _file_there(self) -> tuple[int, int]:
        there = os.stat(self.path)
        return there.st_dev, there.st_ino

    def is_moved(self) -> bool:
        """Whether the path no longer leads to the database that is open here."""
        try:
            return self._file_there() != self._file
        except OSError:
            return True

    @property
    def schema_version(self) -> int:
        return int(self.conn.execute("PRAGMA user_version").fetchone()[0])

    def close(self) -> None:
        with self._lock:
            try:
                self.conn.execute("PRAGMA wal_checkpoint(PASSIVE)")
            except sqlite3.Error:
                pass
            self.conn.close()
            self.closed = True

    @contextmanager
    def tx(self) -> Iterator[sqlite3.Connection]:
        """``BEGIN IMMEDIATE … COMMIT``; rolls back on any exception. Re-entrant on one thread."""
        with self._lock:
            if self.conn.in_transaction:
                yield self.conn
                return
            self.conn.execute("BEGIN IMMEDIATE")
            try:
                yield self.conn
            except BaseException:
                self.conn.execute("ROLLBACK")
                raise
            else:
                self.conn.execute("COMMIT")

    def query(self, sql: str, params: tuple | list = ()) -> list[sqlite3.Row]:
        with self._lock:
            return self.conn.execute(sql, params).fetchall()

    def _migrate(self) -> None:
        if self.schema_version >= SCHEMA_VERSION:
            return
        with self.tx() as c:
            # Re-check under the write lock: another process may have migrated meanwhile.
            version = int(c.execute("PRAGMA user_version").fetchone()[0])
            if version >= SCHEMA_VERSION:
                return
            for schema in _MIGRATIONS[version:]:
                for stmt in schema:
                    if callable(stmt):
                        stmt(c)
                    else:
                        c.execute(stmt)
            c.execute(f"PRAGMA user_version = {SCHEMA_VERSION}")

    # -- helpers ------------------------------------------------------------

    def today(self, at: int | None = None) -> str:
        """The install's calendar day (its time zone) as YYYY-MM-DD."""
        return datetime.fromtimestamp(self.now() if at is None else at, self.tz).strftime("%Y-%m-%d")

    def validate_log_date(self, date: str) -> str:
        """A real, non-future YYYY-MM-DD, else ValueError (never a silent fallback to today)."""
        if not isinstance(date, str) or not _DATE_RE.match(date):
            raise ValueError("date must be YYYY-MM-DD")
        try:
            _date.fromisoformat(date)
        except ValueError:
            raise ValueError(f"not a real date: {date}") from None
        if date > self.today():
            raise ValueError(f"date is in the future: {date}")
        return date

    # -- memories -----------------------------------------------------------

    def insert(self, agent_id: str, content: str, tier: str = "warm", keywords: str | None = None,
               source: str = "agent", created_at: int | None = None, author: str | None = None) -> int:
        content = _check_content(content)
        _check(tier, TIERS, "tier")
        _check(source, SOURCES, "source")
        if (self.author or author) and too_long_for_guest(content, keywords):
            raise ValueError(TOO_LONG)
        ts = self.now() if created_at is None else int(created_at)
        with self.tx() as c:
            cur = c.execute(
                "INSERT INTO memories(agent_id, content, tier, keywords, source, created_at, accessed_at, author)"
                " VALUES (?,?,?,?,?,?,?,?)",
                (agent_id, content, tier, normalize_keywords(keywords), source, ts, ts, self.author or author))
            return int(cur.lastrowid)

    def get(self, id: int) -> sqlite3.Row | None:
        rows = self.query("SELECT * FROM memories WHERE id = ?", (id,))
        return rows[0] if rows else None

    def list_memories(self, agent_id: str, *, tier: str | None = None, limit: int = 50,
                      offset: int = 0) -> list[sqlite3.Row]:
        """Live (not retracted) rows of one agent, newest first."""
        sql = "SELECT * FROM memories WHERE agent_id = ? AND retracted_at IS NULL"
        params: list = [agent_id]
        if tier is not None:
            _check(tier, TIERS, "tier")
            sql += " AND tier = ?"
            params.append(tier)
        sql += " ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?"
        return self.query(sql, params + [int(limit), int(offset)])

    def recent_live(self, agent_id: str, limit: int, content: str | None = None) -> list[sqlite3.Row]:
        """The newest live rows a new one may repeat (dedup candidates): the owner's and the writer's own. Never
        another guest's: what the owner teaches must not rest on a row a guest can take back."""
        sql = ("SELECT * FROM memories WHERE agent_id = ? AND retracted_at IS NULL"
               " AND (author IS NULL OR author = ?)")
        params: list = [agent_id, self.author]
        if content is not None:
            sql += " AND content = ?"
            params.append(content)
        return self.query(sql + " ORDER BY created_at DESC, id DESC LIMIT ?", params + [int(limit)])

    def versions(self, memory_id: int, limit: int = 20) -> list[sqlite3.Row]:
        return self.query("SELECT * FROM memory_versions WHERE memory_id = ? ORDER BY superseded_at DESC, id DESC"
                          " LIMIT ?", (memory_id, limit))

    def _snapshot(self, c: sqlite3.Connection, row: sqlite3.Row, operation: str, now: int) -> None:
        c.execute("INSERT INTO memory_versions(memory_id, content, tier, keywords, operation, superseded_at)"
                  " VALUES (?,?,?,?,?,?)", (row["id"], row["content"], row["tier"], row["keywords"], operation, now))

    def update(self, id: int, *, content: str | None = None, tier: str | None = None,
               keywords: str | None = None) -> bool:
        """Edit a row; the pre-image goes to memory_versions in the same transaction. A change of
        the embedded text (content or keywords) drops the stale vector so backfill re-embeds it."""
        if content is not None:
            content = _check_content(content)
        if tier is not None:
            _check(tier, TIERS, "tier")
        kw = normalize_keywords(keywords) if keywords is not None else None
        with self.tx() as c:
            before = c.execute("SELECT * FROM memories WHERE id = ?", (id,)).fetchone()
            if before is None or (self.author and before["author"] != self.author):
                return False
            if self.author and too_long_for_guest(content or before["content"], before["keywords"] if keywords is None else kw):
                raise ValueError(TOO_LONG)
            now = self.now()
            sets, params = ["updated_at = ?", "accessed_at = ?"], [now, now]
            if content is not None:
                sets.append("content = ?")
                params.append(content)
            if tier is not None:
                sets.append("tier = ?")
                params.append(tier)
            if keywords is not None:
                sets.append("keywords = ?")
                params.append(kw)
            text_changed = (content is not None and content != before["content"]) or \
                           (keywords is not None and kw != before["keywords"])
            if text_changed:
                sets += ["embedding = NULL", "embedding_model = NULL"]
            self._snapshot(c, before, "update", now)
            c.execute(f"UPDATE memories SET {', '.join(sets)} WHERE id = ?", params + [id])
            return True

    def retract(self, id: int, agent_id: str, author: str | None = None) -> RetractOutcome:
        """Take back one's own row without deleting it; with an ``author``, only that author's. One conditional
        UPDATE (no read-then-write race)."""
        author = self.author or author
        with self.tx() as c:
            now = self.now()
            row = c.execute("SELECT * FROM memories WHERE id = ?", (id,)).fetchone()
            done = c.execute("UPDATE memories SET retracted_at = ? WHERE id = ? AND agent_id = ? AND retracted_at IS NULL"
                             " AND (? IS NULL OR author = ?)", (now, id, agent_id, author, author)).rowcount
            if done == 1:
                self._snapshot(c, row, "delete", now)
                return "retracted"
            if row is None:
                return "not_found"
            if row["agent_id"] != agent_id or (author is not None and row["author"] != author):
                return "not_owner"
            return "already_retracted"

    def retract_author(self, agent_id: str, author: str) -> int:
        """Take back every live row of one guest, and all of their log entries. Returns how many."""
        if not author or (self.author and author != self.author):
            raise ValueError("whose memories?")
        with self.tx() as c:
            now = self.now()
            hidden = [self._hide_log(c, log, now) for log in c.execute(
                "SELECT * FROM daily_logs l WHERE agent_id = ? AND author = ? AND NOT EXISTS"
                " (SELECT 1 FROM daily_log_memory k WHERE k.daily_log_id = l.id)", (agent_id, author)).fetchall()]
            rows = c.execute("SELECT * FROM memories WHERE agent_id = ? AND author = ? AND retracted_at IS NULL",
                             (agent_id, author)).fetchall()
            for row in rows:
                c.execute("UPDATE memories SET retracted_at = ? WHERE id = ?", (now, row["id"]))
                self._snapshot(c, row, "delete", now)
            return len(rows) + len(hidden)

    def retract_log(self, log_id: int, agent_id: str, author: str) -> RetractOutcome:
        """Take back one log entry of a guest's."""
        with self.tx() as c:
            log = c.execute("SELECT * FROM daily_logs WHERE id = ?", (log_id,)).fetchone()
            if log is None:
                return "not_found"
            if log["agent_id"] != agent_id or not author or log["author"] != author:
                return "not_owner"
            mirror = c.execute("SELECT memory_id FROM daily_log_memory WHERE daily_log_id = ?", (log_id,)).fetchone()
            if mirror is not None:
                return self.retract(mirror["memory_id"], agent_id, author)
            self._hide_log(c, log, self.now())
            return "retracted"

    def _hide_log(self, c: sqlite3.Connection, log: sqlite3.Row, now: int) -> None:
        """An entry without a searchable copy, such as a filtered one, gets one that is taken back already:
        that is what hides an entry."""
        mid = c.execute(
            "INSERT INTO memories(agent_id, content, tier, source, created_at, accessed_at, retracted_at, author)"
            " VALUES (?,?,?,?,?,?,?,?)",
            (log["agent_id"], log["content"], DAILY_LOG_MIRROR_TIER, "daily_log", log["created_at"], now, now,
             log["author"])).lastrowid
        c.execute("INSERT INTO daily_log_memory(daily_log_id, memory_id) VALUES (?, ?)", (log["id"], mid))

    def record_uses(self, ids, kind: str, agent_id: str | None) -> int:
        """Log real uses; ids that no longer exist are skipped. Returns how many were logged. A guest's do not count."""
        _check(kind, USE_KINDS, "use kind")
        if self.author:
            return 0
        now = self.now()
        n = 0
        with self.tx() as c:
            for i in dict.fromkeys(ids):
                n += c.execute(
                    "INSERT INTO memory_uses(memory_id, used_at, kind, agent_id) SELECT ?, ?, ?, ?"
                    " WHERE EXISTS (SELECT 1 FROM memories WHERE id = ?)"
                    " AND NOT EXISTS (SELECT 1 FROM memory_uses WHERE memory_id = ? AND kind = ? AND agent_id IS ?"
                    " AND used_at > ?)",
                    (i, now, kind, agent_id, i, i, kind, agent_id, now - MEMORY_USE_DEDUP_SECONDS)).rowcount
        return n

    def set_embedding(self, id: int, vec: bytes, model: str, expect_content: str,
                      expect_keywords: object = _ANY) -> bool:
        """Store a vector only if the row still holds the text it was computed from (Marveen's race guard)."""
        sql = "UPDATE memories SET embedding = ?, embedding_model = ? WHERE id = ? AND content = ?"
        params: list = [vec, model, id, expect_content]
        if expect_keywords is not _ANY:
            sql += " AND keywords IS ?"
            params.append(normalize_keywords(expect_keywords))  # type: ignore[arg-type]
        if self.author:
            sql += " AND author = ?"
            params.append(self.author)
        with self.tx() as c:
            return c.execute(sql, params).rowcount == 1

    def claim(self, key: str) -> bool:
        """Claim a once-only job across processes (INSERT OR IGNORE into meta)."""
        with self.tx() as c:
            return c.execute("INSERT OR IGNORE INTO meta(key, value) VALUES (?, ?)", (key, str(self.now()))).rowcount == 1

    def meta_get(self, key: str) -> str | None:
        rows = self.query("SELECT value FROM meta WHERE key = ?", (key,))
        return rows[0]["value"] if rows else None

    def meta_set(self, key: str, value: str) -> None:
        with self.tx() as c:
            c.execute("INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                      (key, str(value)))

    def release(self, key: str) -> None:
        """Give a claim back (the job failed and should be retried by a later hook)."""
        with self.tx() as c:
            c.execute("DELETE FROM meta WHERE key = ?", (key,))

    # -- daily log ----------------------------------------------------------

    def mirror_text(self, date: str, created_at: int, text: str, *, backfilled: bool) -> tuple[str, str]:
        """``[Log YYYY-MM-DD HH:MM] text``; a backfilled entry has no clock time."""
        keywords = f"daily-log, {date}"
        if backfilled:
            return f"[Log {date}] {text}", keywords
        hm = datetime.fromtimestamp(created_at, self.tz).strftime("%H:%M")
        return f"[Log {date} {hm}] {text}", keywords

    def add_daily_log(self, agent_id: str, content: str, date: str | None = None, kind: str = "entry", *,
                      mirror: Callable[[str], str | None] | None = None,
                      author: str | None = None) -> tuple[int, int | None]:
        """Append a log entry. An ``entry`` also gets a searchable cold memory row in the same
        transaction, unless ``mirror`` (given the entry text) returns None. Digests are not mirrored.
        Returns ``(log id, mirror memory id or None)``."""
        content = _check_content(content)
        _check(kind, LOG_KINDS, "log kind")
        author = self.author or author
        if author and too_long_for_guest(content):
            raise ValueError(TOO_LONG)
        now = self.now()
        day = self.today(now) if date is None else self.validate_log_date(date)
        text: str | None = None
        if kind == "entry":
            text = content if mirror is None else mirror(content)
        with self.tx() as c:
            log_id = int(c.execute(
                "INSERT INTO daily_logs(agent_id, date, content, kind, created_at, author) VALUES (?,?,?,?,?,?)",
                (agent_id, day, content, kind, now, author)).lastrowid)
            if not text:
                return log_id, None
            mcontent, mkeywords = self.mirror_text(day, now, text, backfilled=day != self.today(now))
            mid = int(c.execute(
                "INSERT INTO memories(agent_id, content, tier, keywords, source, created_at, accessed_at, author)"
                " VALUES (?,?,?,?,?,?,?,?)",
                (agent_id, mcontent, DAILY_LOG_MIRROR_TIER, mkeywords, "daily_log", now, now, author)).lastrowid)
            c.execute("INSERT INTO daily_log_memory(daily_log_id, memory_id) VALUES (?, ?)", (log_id, mid))
            return log_id, mid

    def daily_log(self, agent_id: str, date: str) -> list[sqlite3.Row]:
        return self.daily_logs(agent_id, date, date)

    def daily_logs(self, agent_id: str, first: str, last: str) -> list[sqlite3.Row]:
        """The entries of a range of days. A guest's entry is gone once its memory was taken back."""
        sql = "SELECT * FROM daily_logs l WHERE l.agent_id = ? AND l.date >= ? AND l.date <= ?"
        if self.schema_version >= 2:  # a read-only store may be on a version 1 database
            sql += (" AND (l.author IS NULL OR NOT EXISTS (SELECT 1 FROM daily_log_memory k JOIN memories m"
                    " ON m.id = k.memory_id WHERE k.daily_log_id = l.id AND m.retracted_at IS NOT NULL))")
        return self.query(sql + " ORDER BY l.date ASC, l.created_at ASC, l.id ASC", (agent_id, first, last))

    def daily_log_by_id(self, log_id: int) -> sqlite3.Row | None:
        rows = self.query("SELECT * FROM daily_logs WHERE id = ?", (log_id,))
        return rows[0] if rows else None

    def daily_log_dates(self, agent_id: str, limit: int = 14) -> list[str]:
        return [r[0] for r in self.query("SELECT DISTINCT date FROM daily_logs WHERE agent_id = ? ORDER BY date DESC"
                                         " LIMIT ?", (agent_id, limit))]


def normalize_keywords(keywords: str | None) -> str | None:
    """Comma-separated, lowercase, trimmed, de-duplicated; None when empty."""
    if keywords is None:
        return None
    parts = [p.strip().lower() for p in str(keywords).split(",")]
    out = list(dict.fromkeys(p for p in parts if p))
    return ", ".join(out) if out else None


TOO_LONG = f"too long: at most {MAX_GUEST_CHARS} characters"


def too_long_for_guest(content: str, keywords: str | None = None) -> bool:
    return len(content.strip()) + len(keywords or "") > MAX_GUEST_CHARS


def _check(value: str, allowed: tuple[str, ...], what: str) -> None:
    if value not in allowed:
        raise ValueError(f"invalid {what}: {value!r} (allowed: {', '.join(allowed)})")


def _check_content(content: str) -> str:
    if not isinstance(content, str) or not content.strip():
        raise ValueError("content must be a non-empty string")
    return content.strip()
