"""Task 2: SQLite store schema, migrations, WAL and the FTS5 check."""

from __future__ import annotations

import sqlite3
import threading

import pytest

from nisso_memory import store as st


def _tree(root):
    return sorted(str(p.relative_to(root)) for p in root.rglob("*"))


def test_creates_db_under_home_only(hermes_home):
    before = _tree(hermes_home)
    s = st.Store(st.db_path(hermes_home))
    s.close()
    after = [p for p in _tree(hermes_home) if p not in before]
    assert after and all(p == "nisso_memory" or p.startswith("nisso_memory/") for p in after)
    assert (hermes_home / "nisso_memory" / "memory.db").is_file()
    assert (hermes_home / "nisso_memory").stat().st_mode & 0o777 == 0o700


def test_wal_and_busy_timeout(hermes_home):
    s = st.Store(st.db_path(hermes_home))
    try:
        assert s.conn.execute("PRAGMA journal_mode").fetchone()[0].lower() == "wal"
        assert s.conn.execute("PRAGMA busy_timeout").fetchone()[0] == 5000
        assert s.conn.execute("PRAGMA foreign_keys").fetchone()[0] == 1
    finally:
        s.close()


def test_user_version_is_3(hermes_home):
    s = st.Store(st.db_path(hermes_home))
    try:
        assert s.schema_version == 3
        assert s.conn.execute("PRAGMA user_version").fetchone()[0] == 3
    finally:
        s.close()


def test_migrate_is_idempotent(hermes_home):
    p = st.db_path(hermes_home)
    st.Store(p).close()
    s = st.Store(p)
    try:
        names = {r[0] for r in s.conn.execute("SELECT name FROM sqlite_master")}
        for t in ("memories", "memories_fts", "memory_versions", "memory_uses", "daily_logs",
                  "daily_log_memory", "meta", "memories_ai", "memories_ad", "memories_au"):
            assert t in names
        assert s.schema_version == 3
    finally:
        s.close()


def test_fts_folds_hungarian_accents(hermes_home):
    s = st.Store(st.db_path(hermes_home))
    try:
        with s.tx() as c:
            c.execute("INSERT INTO memories(agent_id, content, keywords, created_at, accessed_at) VALUES (?,?,?,?,?)",
                      ("a", "A felmondási idő 30 nap.", "munkajog", 1, 1))
        rows = s.conn.execute("SELECT rowid FROM memories_fts WHERE memories_fts MATCH ?", ("felmondasi*",)).fetchall()
        assert len(rows) == 1
        rows = s.conn.execute("SELECT rowid FROM memories_fts WHERE memories_fts MATCH ?", ("munkajog*",)).fetchall()
        assert len(rows) == 1
    finally:
        s.close()


def test_fts_follows_update_and_delete(hermes_home):
    s = st.Store(st.db_path(hermes_home))
    try:
        with s.tx() as c:
            c.execute("INSERT INTO memories(agent_id, content, created_at, accessed_at) VALUES ('a','alma',1,1)")
            c.execute("UPDATE memories SET content='korte' WHERE id=1")
        q = "SELECT count(*) FROM memories_fts WHERE memories_fts MATCH ?"
        assert s.conn.execute(q, ("alma",)).fetchone()[0] == 0
        assert s.conn.execute(q, ("korte",)).fetchone()[0] == 1
        with s.tx() as c:
            c.execute("DELETE FROM memories WHERE id=1")
        assert s.conn.execute(q, ("korte",)).fetchone()[0] == 0
    finally:
        s.close()


def test_schema_checks_reject_bad_values(hermes_home):
    s = st.Store(st.db_path(hermes_home))
    try:
        with pytest.raises(sqlite3.IntegrityError):
            with s.tx() as c:
                c.execute("INSERT INTO memories(agent_id, content, tier, created_at, accessed_at) VALUES ('a','x','lukewarm',1,1)")
        with pytest.raises(sqlite3.IntegrityError):
            with s.tx() as c:
                c.execute("INSERT INTO memories(agent_id, content, source, created_at, accessed_at) VALUES ('a','x','robot',1,1)")
    finally:
        s.close()


def test_fts5_available_true():
    assert st.fts5_available() is True


def test_user_path_is_sanitised(hermes_home):
    assert st.db_path(hermes_home) == hermes_home / "nisso_memory" / "memory.db"
    assert st.db_path(hermes_home, user="alice") == hermes_home / "nisso_memory" / "users" / "alice.db"
    for bad in ("../x", "a/b", "", ".", "..", "x\\y", "a\x00b"):
        with pytest.raises(ValueError):
            st.db_path(hermes_home, user=bad)


def test_two_connections_write_concurrently(hermes_home):
    p = st.db_path(hermes_home)
    a, b = st.Store(p), st.Store(p)
    errors: list[BaseException] = []

    def writer(s, tag):
        try:
            for i in range(50):
                with s.tx() as c:
                    c.execute("INSERT INTO memories(agent_id, content, created_at, accessed_at) VALUES (?,?,?,?)",
                              (tag, f"{tag} row {i}", i, i))
        except BaseException as e:  # pragma: no cover - the assertion reports it
            errors.append(e)

    ts = [threading.Thread(target=writer, args=(a, "a")), threading.Thread(target=writer, args=(b, "b"))]
    for t in ts:
        t.start()
    for t in ts:
        t.join()
    try:
        assert errors == []
        assert a.conn.execute("SELECT count(*) FROM memories").fetchone()[0] == 100
    finally:
        a.close()
        b.close()
