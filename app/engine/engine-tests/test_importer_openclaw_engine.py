"""An OpenClaw install read with the real, pinned engine's own Python: the official importer finds its YAML library there,
the engine takes the MCP servers, and the conversations go into a database of its own.
Run by scripts/sharing/engine-tests.sh."""

from __future__ import annotations

import contextlib
import json
import os
import sqlite3
import sys
from pathlib import Path

import pytest

if os.environ.get("NISSO_ENGINE_TESTS") != "1":
    pytest.exit("run these with scripts/sharing/engine-tests.sh: they must not see the real ~/.hermes", 2)

sys.path.insert(0, str(Path(__file__).parent))
from test_importer_sessions import helper, tree  # noqa: E402

T = 1_795_444_000_000


def event(n: int, **message) -> str:
    return json.dumps({"type": "message", "id": f"e{n}", "parentId": f"e{n - 1}" if n > 1 else None, "message": {"timestamp": T + n, **message}})


@pytest.fixture
def source(tmp_path: Path) -> Path:
    root = tmp_path / ".openclaw"
    for folder in ("workspace/skills/review", "skills/shared", "agents/main/agent", "agents/main/sessions"):
        (root / folder).mkdir(parents=True)
    (root / "workspace/SOUL.md").write_text("I am OpenClaw.")
    (root / "workspace/skills/review/SKILL.md").write_text("---\nname: review\ndescription: x\n---\nUse OpenClaw.\n")
    (root / "skills/shared/SKILL.md").write_text("---\nname: shared\ndescription: x\n---\n")
    (root / "openclaw.json").write_text(json.dumps({"mcp": {"servers": {
        "time": {"command": "uvx", "args": ["mcp-server-time", "yes", "007"], "env": {"A_KEY": "s3cret"}, "requestTimeoutMs": 9000},
        "web": {"url": "https://x.example/mcp", "headers": {"X": "1"}, "toolFilter": {"include": ["get_*"]}},
    }}}))
    with contextlib.closing(sqlite3.connect(root / "agents/main/agent/openclaw-agent.sqlite")) as c:
        c.executescript("""
            CREATE TABLE session_windows (session_id TEXT, session_key TEXT, created_at INTEGER, started_at INTEGER, ended_at INTEGER);
            CREATE TABLE session_nodes (session_key TEXT, label TEXT, archived_at INTEGER, pinned_at INTEGER);
            CREATE TABLE transcript_events (session_id TEXT, seq INTEGER, event_json TEXT, created_at INTEGER, event_zstd BLOB);
            PRAGMA user_version = 38;""")
        c.execute("INSERT INTO session_windows VALUES ('a', 'agent:main:main', ?, ?, ?)", (T, T, T + 9))
        c.execute("INSERT INTO session_nodes VALUES ('agent:main:main', 'Files', ?, ?)", (T, T))
        events = [
            json.dumps({"type": "session", "id": "a"}), event(1, role="user", content="Žluťoučký  look"),
            event(2, role="assistant", content=[{"type": "thinking", "thinking": "hm"}, {"type": "toolCall", "id": "c", "name": "read", "arguments": {"p": 1}}]),
            event(3, role="toolResult", toolCallId="c", toolName="read", content=[{"type": "text", "text": "body"}]),
            event(4, role="assistant", content="done"), json.dumps({"type": "hologram", "id": "e5", "parentId": "e4"}),
        ]
        c.executemany("INSERT INTO transcript_events VALUES ('a', ?, ?, ?, NULL)", [(i, e, T + i) for i, e in enumerate(events)])
        c.commit()
    (root / "agents/main/sessions/b.jsonl").write_text("\n".join([json.dumps({"type": "session", "id": "b"}), event(1, role="user", content="old")]))
    return root


def test_the_official_importer_runs_on_the_engines_python(source: Path, tmp_path: Path):
    before, out = tree(source), tmp_path / "stage"
    answer = helper(tmp_path, "stage", "--kind", "openclaw", "--source", source, "--agent", "main", "--out", out, "--with-keys")
    assert answer == {"ok": True, "problems": [], "left_out": [], "not_brought": []}
    servers = json.loads((out / "config.json").read_text())["mcp_servers"]
    assert servers == {
        "time": {"command": "uvx", "args": ["mcp-server-time", "yes", "007"], "env": {"A_KEY": "s3cret"}, "timeout": 9},
        "web": {"url": "https://x.example/mcp", "headers": {"X": "1"}, "tools": {"include": ["get_*"]}},
    }
    assert sorted(p.name for p in (out / "skills").iterdir()) == ["review", "shared"]
    assert (out / "skills/review/SKILL.md").read_bytes() == (source / "workspace/skills/review/SKILL.md").read_bytes()
    assert tree(source) == before


def test_the_engine_takes_the_conversations(source: Path, tmp_path: Path):
    import persistence_assembly

    out = tmp_path / "sessions.jsonl"
    answer = helper(tmp_path, "sessions", "--kind", "openclaw", "--source", source, "--agent", "main", "--work", tmp_path / "work", "--out", out)
    assert answer == {"ok": True, "sessions": 2, "messages": 5, "failed": []}
    sessions = [json.loads(line) for line in out.read_text().splitlines()]
    assert [s.pop("_unmapped") for s in sessions] == [1, 0]
    home = tmp_path / "new"
    home.mkdir()
    with persistence_assembly.open_persistence(persistence_assembly.profile_scope(home=home), eager=True) as store:
        result = store.maintenance.import_sessions(sessions)
    assert not getattr(result, "errors", ()), result
    with contextlib.closing(sqlite3.connect(home / "state.db")) as c:
        assert c.execute("SELECT id, source, title, archived, pinned, started_at, ended_at FROM sessions ORDER BY id").fetchall() == [
            ("openclaw-main-a", "openclaw", "Files", 1, 1, T / 1000, (T + 9) / 1000),
            ("openclaw-main-b", "openclaw", None, 0, 0, (T + 1) / 1000, None)]
        rows = c.execute("SELECT role, content, reasoning, tool_call_id, tool_name, timestamp FROM messages WHERE session_id = 'openclaw-main-a' ORDER BY id").fetchall()
        calls = c.execute("SELECT tool_calls FROM messages WHERE tool_calls IS NOT NULL").fetchone()[0]
    assert [r[0] for r in rows] == ["user", "assistant", "tool", "assistant"]
    assert rows[0][1] == "Žluťoučký  look" and rows[1][2] == "hm" and rows[2][1:5] == ("body", None, "c", "read")
    assert rows[0][5] == (T + 1) / 1000 and json.loads(calls)[0]["function"] == {"name": "read", "arguments": '{"p": 1}'}
