"""The import helper's `sessions` (and `retired`) with the real, pinned engine: the source is made by the engine itself.
Run by scripts/sharing/engine-tests.sh."""

from __future__ import annotations

import contextlib
import json
import os
import sqlite3
import subprocess
import sys
import warnings
from pathlib import Path

import pytest

if os.environ.get("NISSO_ENGINE_TESTS") != "1":
    pytest.exit("run these with scripts/sharing/engine-tests.sh: they must not see the real ~/.hermes", 2)

with warnings.catch_warnings():
    warnings.simplefilter("ignore", DeprecationWarning)  # the helper uses it on purpose: it exports what the API imports
    from hermes_state import SessionDB

HELPER = Path(__file__).resolve().parents[1] / "importer" / "nisso_import.py"
CLEARED = ("model", "model_config", "billing_provider", "billing_base_url", "billing_mode", "system_prompt")
DAY = 86_400
START = 1_750_000_000.0


def tree(root: Path) -> dict[str, tuple]:
    return {str(p.relative_to(root)): (p.stat().st_mtime_ns, p.read_bytes() if p.is_file() else None) for p in sorted(root.rglob("*"))}


def message(text: str, at: float, **more) -> dict:
    return {"role": "user", "content": text, "timestamp": at, **more}


@pytest.fixture
def home(tmp_path: Path) -> Path:
    home = tmp_path / "old"
    home.mkdir()
    (home / "config.yaml").write_text("mcp_servers:\n  x: {command: npx, env: {A_KEY: s3cret}, enabled: yes}\n")

    def session(sid: str, started: float, messages: list, source: str = "cli", **more) -> dict:
        return {"id": sid, "source": source, "started_at": started, "messages": messages, **more}

    # Imported by the engine into its own new database, then set to what an old install can hold.
    sessions = [
        session("parent", START + 50, [message("archived", START, active=0), message("summed up", START + 1, active=0, compacted=1),
                                       message("Žluťoučký   §", START + 2)], end_reason="compression"),
        session("child", START, [message("later", START + 20 * DAY)], parent_session_id="parent", cwd=str(home / "work"),
                model="big", model_config={"a": 1}, billing_provider="p", billing_base_url="https://p.example",
                billing_mode="m", system_prompt="You are old."),
        session("night", START + 60, [message("run", START + 60)], source="cron", cwd="/tmp"),
    ]
    db = SessionDB(home / "state.db")
    try:
        assert db.create_session("made-by-the-engine", "cli")
    finally:
        db.close()
    import persistence_assembly

    with persistence_assembly.open_persistence(persistence_assembly.profile_scope(home=home), eager=True) as store:
        result = store.maintenance.import_sessions(sessions)
    assert not getattr(result, "errors", ()), result
    with contextlib.closing(sqlite3.connect(home / "state.db")) as c:
        c.execute("PRAGMA foreign_keys=OFF")
        c.execute("DELETE FROM sessions WHERE id = 'made-by-the-engine'")
        c.commit()
        c.execute("PRAGMA journal_mode=DELETE")
        c.execute("PRAGMA journal_mode=WAL")
    return home


def helper(tmp_path: Path, *args) -> dict:
    shim = tmp_path / "shim"
    shim.mkdir(exist_ok=True)
    # -I, and an environment that names the source as the active home: it must not be used.
    env = {"HOME": str(shim), "PATH": "/usr/bin:/bin", "HERMES_HOME": str(tmp_path / "old")}
    root = str(Path(sys.modules["hermes_state"].__file__).parent)
    start = f"import sys, runpy; sys.path.append({root!r}); sys.argv = sys.argv[1:]; runpy.run_path(sys.argv[0], run_name='__main__')"
    p = subprocess.run([sys.executable, "-I", "-B", "-c", start, HELPER, *map(str, args)], capture_output=True, text=True, env=env)
    assert p.returncode == 0, p.stdout + p.stderr
    assert p.stderr == "" and list(shim.iterdir()) == []
    return json.loads(p.stdout)


@pytest.fixture
def export(home: Path, tmp_path: Path):
    def export(*flags) -> tuple[dict, list[dict]]:
        out = tmp_path / "out.jsonl"
        answer = helper(tmp_path, "sessions", "--kind", "hermes", "--source", home, "--agent", "default",
                        "--work", tmp_path / "work", "--out", out, *flags)
        return answer, [json.loads(line) for line in out.read_text().splitlines()]

    return export


def test_sessions_keep_parent_before_child_and_archived_messages(export):
    answer, sessions = export()
    assert answer == {"ok": True, "sessions": 2, "messages": 4, "failed": []}
    assert [s["id"] for s in sessions] == ["parent", "child"]  # the child's start is earlier
    assert [(m["content"], m["active"], m["compacted"]) for m in sessions[0]["messages"]] == [
        ("archived", 0, 0), ("summed up", 0, 1), ("Žluťoučký   §", 1, 0)]
    assert sessions[1]["parent_session_id"] == "parent"
    assert all("timings" not in s for s in sessions)


def test_old_model_and_provider_are_cleared(export):
    _, sessions = export("--automatic")
    for s in sessions:
        assert {k: s[k] for k in CLEARED} == dict.fromkeys(CLEARED)
    cwd = {s["id"]: s["cwd"] for s in sessions}
    assert cwd["child"] is None and cwd["night"] == "/tmp"


def test_automatic_runs_only_when_asked(export):
    assert [s["id"] for s in export("--automatic")[1]] == ["parent", "child", "night"]


def test_since_takes_the_compressed_parts_of_a_conversation_too(export):
    assert [s["id"] for s in export("--since", START + 10 * DAY)[1]] == ["parent", "child"]
    assert export("--since", START + 30 * DAY)[1] == []


def test_since_goes_by_last_activity_and_leaves_the_child_its_parent(export, home):
    with contextlib.closing(sqlite3.connect(home / "state.db")) as c:
        c.execute("UPDATE sessions SET end_reason = 'session_reset' WHERE id = 'parent'")
        c.commit()
    _, sessions = export("--since", START + 10 * DAY)
    assert [(s["id"], s["parent_session_id"]) for s in sessions] == [("child", "parent")]


def test_a_conversation_that_is_no_text_fails_alone(export, home):
    with contextlib.closing(sqlite3.connect(home / "state.db")) as c:
        c.execute("UPDATE sessions SET title = x'ff00' WHERE id = 'parent'")
        c.commit()
    answer, sessions = export()
    assert answer == {"ok": True, "sessions": 1, "messages": 1, "failed": ["parent"]}
    assert [s["id"] for s in sessions] == ["child"]


def test_source_is_untouched_and_the_copy_is_gone(export, home, tmp_path):
    before = tree(home)
    export("--automatic")
    assert tree(home) == before
    assert list((tmp_path / "work").iterdir()) == []


def test_what_is_exported_can_be_imported_again(export, tmp_path):
    import persistence_assembly

    _, sessions = export("--automatic")
    target = tmp_path / "target"
    target.mkdir()
    with persistence_assembly.open_persistence(persistence_assembly.profile_scope(home=target), eager=True) as store:
        result = store.maintenance.import_sessions(sessions)
    assert not getattr(result, "errors", ()), result
    with contextlib.closing(sqlite3.connect(target / "state.db")) as c:
        assert c.execute("SELECT count(*) FROM messages").fetchone() == (5,)


def test_scan_compares_with_the_engines_own_schema(home, tmp_path):
    def scan() -> dict:
        return helper(tmp_path, "scan", "--kind", "hermes", "--source", home, "--work", tmp_path / "work")["agents"][0]

    assert (scan()["sessions_error"], scan()["sessions"]["people"], scan()["sessions"]["automatic"]) == (None, 2, 1)
    assert scan()["mcp"] == [{"name": "x", "needs_keys": True, "uses_source_path": False}] and scan()["problems"] == []
    with contextlib.closing(sqlite3.connect(home / "state.db")) as c:
        c.execute("UPDATE schema_version SET version = version + 1")
        c.commit()
    assert scan()["sessions_error"] == "newer_schema"


def test_retired_knows_the_engines_prefix(home, tmp_path):
    db = SessionDB(home / "state.db")
    try:
        assert db.delete_session("night")
    finally:
        db.close()
    assert helper(tmp_path, "retired", "--db", home / "state.db", "--work", tmp_path / "work")["ids"] == ["night"]
