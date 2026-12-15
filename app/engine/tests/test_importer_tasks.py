"""The import of the boards' tasks, as the app runs it. The table is a short one here; the engine's own is in
engine-tests/test_importer_tasks_engine.py."""

from __future__ import annotations

import contextlib
import json
import os
import sqlite3
import subprocess
from pathlib import Path

import pytest
from test_importer_engine import IMPORTER, python, tree_hash, write  # noqa: F401 - `python` is a fixture

SCHEMA = """
CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, title TEXT NOT NULL, assignee TEXT, status TEXT NOT NULL, created_by TEXT,
  created_at INTEGER NOT NULL DEFAULT 0, workspace_kind TEXT NOT NULL DEFAULT 'scratch', workspace_path TEXT, branch_name TEXT, worker_pid INTEGER,
  claim_lock TEXT, session_id TEXT, project_id TEXT, model_override TEXT, provider_override TEXT,
  consecutive_failures INTEGER NOT NULL DEFAULT 0, last_failure_error TEXT{more});
CREATE TABLE IF NOT EXISTS task_links (parent_id TEXT, child_id TEXT, PRIMARY KEY (parent_id, child_id));
CREATE TABLE IF NOT EXISTS task_comments (id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT, author TEXT, body TEXT, created_at INTEGER);
CREATE TABLE IF NOT EXISTS task_events (id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT, run_id INTEGER, kind TEXT, payload TEXT, created_at INTEGER);
CREATE TABLE IF NOT EXISTS task_runs (id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT, profile TEXT, status TEXT, outcome TEXT, worker_pid INTEGER, ended_at INTEGER);
CREATE TABLE IF NOT EXISTS task_attachments (id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT, filename TEXT, stored_path TEXT, uploaded_by TEXT);
CREATE TABLE IF NOT EXISTS kanban_notify_subs (task_id TEXT, chat_id TEXT);
"""
OLD, NEW = SCHEMA.format(more=""), SCHEMA.format(more=", goal_mode INTEGER NOT NULL DEFAULT 0")
BOTS = {"default": "default", "dev": "dev-nisso"}


def make(db: Path, schema: str = OLD, **tables) -> None:
    db.parent.mkdir(parents=True, exist_ok=True)
    with contextlib.closing(sqlite3.connect(db)) as c:
        c.execute("PRAGMA journal_mode=WAL")
        c.executescript(schema)
        for table, rows in tables.items():
            for r in rows:
                c.execute(f"INSERT INTO {table} ({','.join(r)}) VALUES ({','.join('?' * len(r))})", list(r.values()))
        c.commit()


def rows(db: Path, sql: str) -> list[tuple]:
    with contextlib.closing(sqlite3.connect(db)) as c:
        return c.execute(sql).fetchall()


def task(id: str, status: str, **more) -> dict:
    return {"id": id, "title": f"Do {id}", "status": status, "assignee": "dev", "created_by": "dev", **more}


@pytest.fixture
def old(tmp_path: Path) -> Path:
    old = tmp_path / "old"
    note = write(old / "kanban/attachments/t1/note.txt", "hello")
    secret = write(tmp_path / "private.txt", "not yours")
    make(old / "kanban.db",
         tasks=[
             task("t1", "done", model_override="big", workspace_path=str(old / "kanban/workspaces/t1")),
             task("t2", "ready", model_override="big", provider_override="p", worker_pid=1, claim_lock="x", session_id="s", project_id="p", consecutive_failures=2),
             task("t3", "todo", assignee="gone"), task("t4", "blocked"), task("t5", "blocked"),
             task("t6", "running", workspace_kind="dir", workspace_path=str(tmp_path)),
             task("t7", "archived", assignee="gone"),
             task("t8", "triage", workspace_kind="worktree", workspace_path=str(old / "kanban"), branch_name="b", assignee=None)],
         task_links=[{"parent_id": "t2", "child_id": "t3"}],
         task_comments=[{"task_id": "t1", "author": "dev", "body": "Žluť"}, {"task_id": "t2", "author": "user", "body": "Go"}],
         task_runs=[{"task_id": "t1", "profile": "dev", "status": "done", "outcome": "completed", "worker_pid": 7},
                    {"task_id": "t6", "profile": "dev", "status": "running", "worker_pid": 8}],
         task_events=[{"task_id": "t1", "run_id": 1, "kind": "completed"}, {"task_id": "t4", "kind": "blocked", "payload": '{"reason": "why"}'},
                      {"task_id": "t5", "kind": "blocked"}, {"task_id": "t5", "kind": "unblocked"}],
         task_attachments=[{"task_id": "t1", "filename": "note.txt", "stored_path": str(note), "uploaded_by": "dev"},
                           {"task_id": "t1", "filename": "x", "stored_path": str(secret)},
                           {"task_id": "t2", "filename": "y", "stored_path": str(old / "nowhere")}],
         kanban_notify_subs=[{"task_id": "t1", "chat_id": "42"}])
    make(old / "kanban/boards/shop/kanban.db", tasks=[task("s1", "done"), task("s2", "ready")], task_events=[{"task_id": "s1", "kind": "completed"}])
    write(old / "kanban/boards/shop/board.json", json.dumps({"slug": "shop", "name": "Žofie's shop", "icon": "📦", "default_workdir": str(old), "project_id": "p"}))
    write(old / "kanban/boards/empty/board.json", "{}")
    make(old / "kanban/boards/empty/kanban.db")
    write(old / "kanban/boards/default/kanban.db", "")
    write(old / "kanban/boards/away/board.json", '{"archived": true}')
    make(old / "kanban/boards/away/kanban.db", tasks=[task("a1", "ready")])
    return old


@pytest.fixture
def new(tmp_path: Path) -> Path:
    new = tmp_path / "engine" / "home"
    make(new / "kanban.db", NEW, tasks=[task("n1", "running", assignee="default")],
         task_runs=[{"task_id": "n1", "profile": "default", "status": "running"}], task_events=[{"task_id": "n1", "run_id": 1, "kind": "claimed"}])
    return new


@pytest.fixture
def run(python: Path, old: Path, new: Path, tmp_path: Path):  # noqa: F811
    write(python.parents[2] / "engine/hermes_cli/__init__.py", "")
    write(python.parents[2] / "engine/hermes_cli/kanban_db.py", f"SCHEMA_SQL = {NEW!r}\n")

    def run(command: str = "tasks", *args, code: int = 0) -> dict:
        args = args or (("--home", new, "--bots", json.dumps(BOTS)) if command == "tasks" else ())
        args = (command, "--kind", "hermes", "--source", old, "--work", tmp_path / "work", *args)
        p = subprocess.run([python, "-I", "-B", IMPORTER / "nisso_import.py", *map(str, args)],
                           capture_output=True, text=True, env={"HOME": str(tmp_path), "PATH": "/usr/bin:/bin"})
        assert p.returncode == code, p.stdout + p.stderr
        return json.loads(p.stdout)

    return run


def test_scan_counts_the_tasks_of_all_boards_with_the_main_agent(run, old):
    write(old / "profiles/dev/config.yaml", "{}\n")
    assert [(a["tasks"], a["problems"]) for a in run("scan")["agents"]] == [(10, []), (0, [])]
    write(old / "kanban/boards/shop/kanban.db", "this is no database, however long it goes on")
    for end in ("-wal", "-shm"):
        (old / f"kanban/boards/shop/kanban.db{end}").unlink(missing_ok=True)
    assert [(a["tasks"], a["problems"]) for a in run("scan")["agents"]] == [(8, ["tasks"]), (0, [])]


def test_all_boards_come_and_the_source_is_not_touched(run, old, new):
    before = tree_hash(old)
    assert run() == {"ok": True, "tasks": 10, "existing": 0, "paused": 5, "unassigned": 1, "models_cleared": 1, "lost_files": 2, "unreadable": [], "archived": []}
    assert tree_hash(old) == before
    assert sorted(p.name for p in (new / "kanban/boards").iterdir()) == ["shop"]
    shop = json.loads((new / "kanban/boards/shop/board.json").read_text())
    assert (shop["slug"], shop["name"], shop["icon"], shop["default_workdir"], shop["project_id"], shop["archived"]) == ("shop", "Žofie's shop", "📦", None, None, False)
    assert rows(new / "kanban/boards/shop/kanban.db", "SELECT id, status FROM tasks ORDER BY id") == [("s1", "done"), ("s2", "scheduled")]


def test_open_tasks_wait_for_the_user_and_the_rest_stays_as_it_was(run, new, tmp_path):
    run()
    db = new / "kanban.db"
    assert rows(db, "SELECT id, status, assignee, model_override FROM tasks ORDER BY id") == [
        ("n1", "running", "default", None), ("t1", "done", "dev-nisso", "big"), ("t2", "scheduled", "dev-nisso", None), ("t3", "scheduled", None, None),
        ("t4", "blocked", "dev-nisso", None), ("t5", "blocked", "dev-nisso", None), ("t6", "scheduled", "dev-nisso", None), ("t7", "archived", "gone", None),
        ("t8", "scheduled", None, None)]
    # A block without this passes by itself in the engine.
    for t in ("t4", "t5"):
        assert rows(db, f"SELECT kind FROM task_events WHERE task_id = '{t}' ORDER BY id DESC LIMIT 1") == [("blocked",)]
    assert rows(db, "SELECT worker_pid, claim_lock, session_id, project_id, provider_override, consecutive_failures FROM tasks WHERE id = 't2'") == [(None,) * 5 + (0,)]
    assert rows(db, "SELECT workspace_kind, workspace_path, branch_name FROM tasks WHERE id IN ('t1', 't6', 't8') ORDER BY id") == [
        ("scratch", None, None), ("dir", str(tmp_path), None), ("scratch", None, None)]
    assert rows(db, "SELECT parent_id, child_id FROM task_links") == [("t2", "t3")]
    assert rows(db, "SELECT task_id, author, body FROM task_comments") == [("t1", "dev-nisso", "Žluť"), ("t2", "user", "Go")]
    assert rows(db, "SELECT count(*) FROM kanban_notify_subs") == [(0,)]


def test_runs_get_free_numbers_and_their_events_follow(run, new):
    run()
    assert rows(new / "kanban.db", "SELECT id, task_id, profile, status, outcome, worker_pid FROM task_runs ORDER BY id") == [
        (1, "n1", "default", "running", None, None), (2, "t1", "dev-nisso", "done", "completed", None), (3, "t6", "dev-nisso", "released", "reclaimed", None)]
    assert rows(new / "kanban.db", "SELECT run_id FROM task_events WHERE kind = 'completed'") == [(2,)]


def test_old_events_are_no_news_on_a_board_that_the_app_watches(run, new):
    run()
    db = new / "kanban.db"
    assert rows(db, "SELECT task_id FROM task_events WHERE id > 0") == [("n1",)]
    with contextlib.closing(sqlite3.connect(db)) as c:
        assert c.execute("INSERT INTO task_events (task_id, kind) VALUES ('n1', 'x')").lastrowid == 2
    assert rows(new / "kanban/boards/shop/kanban.db", "SELECT id, kind FROM task_events") == [(1, "completed"), (2, "scheduled")]


def test_only_files_of_the_old_install_come(run, new):
    run()
    target = new / "kanban/attachments/t1/note.txt"
    assert rows(new / "kanban.db", "SELECT filename, stored_path, uploaded_by FROM task_attachments") == [("note.txt", str(target), "dev-nisso")]
    assert target.read_text() == "hello"
    assert [p.name for p in (new / "kanban/attachments").rglob("*") if p.is_file()] == ["note.txt"]


def test_a_second_run_brings_only_what_is_new(run, old, new):
    run()
    with contextlib.closing(sqlite3.connect(new / "kanban.db")) as c:
        c.execute("UPDATE tasks SET status = 'done' WHERE id = 't2'")
        c.commit()
    make(old / "kanban.db", tasks=[task("t9", "ready")])
    again = run()
    assert (again["tasks"], again["existing"], again["paused"], again["lost_files"]) == (1, 10, 1, 0)
    assert rows(new / "kanban.db", "SELECT status FROM tasks WHERE id = 't2'") == [("done",)]
    assert rows(new / "kanban.db", "SELECT count(*) FROM task_comments") == [(2,)]


def test_a_run_that_ended_before_the_board_was_shown_goes_on(run, new):
    run()
    (new / "kanban/boards/shop/board.json").unlink()
    assert run()["tasks"] == 0
    assert json.loads((new / "kanban/boards/shop/board.json").read_text())["name"] == "Žofie's shop"


def test_a_damaged_board_and_one_put_away_here_hold_nothing_up(run, old, new):
    write(new / "kanban/boards/shop/board.json", '{"archived": true}')
    write(old / "kanban/boards/bad/board.json", '{"name": "Bad"}')
    write(old / "kanban/boards/bad/kanban.db", "this is no database, however long it goes on")
    r = run()
    assert (r["tasks"], r["unreadable"], r["archived"]) == (8, ["Bad"], ["Žofie's shop"])
    assert not (new / "kanban/boards/shop/kanban.db").exists()


def test_a_board_comes_as_a_whole_or_not_at_all(run, new):
    with contextlib.closing(sqlite3.connect(new / "kanban.db")) as c:
        c.execute("CREATE TRIGGER no BEFORE INSERT ON task_links BEGIN SELECT RAISE(ABORT, 'no'); END")
    assert run(code=1)["error"] == "failed"
    assert rows(new / "kanban.db", "SELECT id FROM tasks") == [("n1",)]


def test_the_source_is_never_the_target(run, old):
    before = tree_hash(old)
    for home in (old, old / "kanban"):
        assert run("tasks", "--home", home, "--bots", "{}", code=1)["error"] == "bad_path"
    assert tree_hash(old) == before
    assert run("tasks", "--home", old.parent / "none", "--bots", "{}", code=1)["error"] == "usage"
    assert os.listdir(old.parent / "work") == []
