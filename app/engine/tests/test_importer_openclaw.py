"""The import helper on an OpenClaw install, run as the app runs it. The installs are made up here, in the current format
(agents.entries, SQLite) and the older one (agents.list, sessions/*.jsonl). How the official script does with the engine's own
Python is in engine-tests/test_importer_openclaw_engine.py."""

from __future__ import annotations

import contextlib
import json
import os
import sqlite3
import subprocess
import sys
import time
from compression import zstd
from datetime import datetime
from pathlib import Path

import pytest
import yaml

from test_importer_engine import IMPORTER, python, tree_hash, write  # noqa: F401 - python is a fixture

import openclaw_source  # noqa: E402 - test_importer_engine puts the importer on the path
from openclaw_sessions import SESSION_ID, active_branch  # noqa: E402
from openclaw_settings import load_json5  # noqa: E402
from openclaw_source import cut_at_headings  # noqa: E402

T = 1_795_444_000_000  # 23 Nov 2026, in ms
MEMORY = """
Before any heading.

# Work

Uses `~/.openclaw` every day
and OpenClaw too.

```sh
# comment, not a heading
run
```

| a | b |
|---|---|
| 1 | 2 |

## Tools\r
tea
   # Last"""
SCHEMA = """
CREATE TABLE session_nodes (session_key TEXT PRIMARY KEY, current_session_id TEXT, label TEXT, display_name TEXT,
  pinned_at INTEGER, archived_at INTEGER);
CREATE TABLE session_windows (session_id TEXT PRIMARY KEY, session_key TEXT NOT NULL, created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL, started_at INTEGER, ended_at INTEGER, display_name TEXT);
CREATE TABLE transcript_events (session_id TEXT NOT NULL, seq INTEGER NOT NULL, event_json TEXT, created_at INTEGER NOT NULL,
  event_zstd BLOB, PRIMARY KEY (session_id, seq));
CREATE TABLE session_transcript_active_events (session_id TEXT NOT NULL, active_position INTEGER NOT NULL,
  event_seq INTEGER NOT NULL, PRIMARY KEY (session_id, active_position));
"""


def said(n: int, parent: int | None = None, **message) -> dict:
    """A message event; its parent is the one before it unless `parent` says otherwise."""
    before = n - 1 if parent is None else parent
    return {"type": "message", "id": f"e{n}", "parentId": f"e{before}" if before else None, "message": {"timestamp": T + n * 1000, **message}}


def parts(*items) -> list[dict]:
    return [{"type": "text", "text": i} if isinstance(i, str) else i for i in items]


TALK = [
    said(1, role="user", content="Žluťoučký  look"),
    said(2, role="assistant", content=parts({"type": "thinking", "thinking": "hm"}, "checking", {"type": "toolCall", "id": "c1", "name": "read", "arguments": {"path": "/x"}})),
    said(3, role="toolResult", toolCallId="c1", toolName="read", isError=False, content=parts("file body " * 200)),
    said(4, role="assistant", content=parts("done", "then")),
]


def header(sid: str) -> dict:
    return {"type": "session", "version": 3, "id": sid, "timestamp": "2026-11-23T14:26:40.000Z", "cwd": "/tmp"}


def add_session(c: sqlite3.Connection, sid: str, events: list[dict], key: str | None = None, label: str | None = None,
                active: list[int] | None = None, at: int = T) -> None:
    key = key or f"agent:main:{sid}"
    c.execute("INSERT OR IGNORE INTO session_nodes VALUES (?, ?, ?, NULL, NULL, NULL)", (key, sid, label))
    c.execute("INSERT INTO session_windows VALUES (?, ?, ?, ?, ?, NULL, NULL)", (sid, key, at, at, at))
    for seq, event in enumerate([header(sid), *events]):
        raw = json.dumps(event).encode()
        big = len(raw) > 500
        c.execute("INSERT INTO transcript_events VALUES (?, ?, ?, ?, ?)",
                  (sid, seq, None if big else raw.decode(), at + seq * 1000, zstd.compress(raw) if big else None))
    for position, seq in enumerate(range(1, len(events) + 1) if active is None else active):
        c.execute("INSERT INTO session_transcript_active_events VALUES (?, ?, ?)", (sid, position, seq))


@contextlib.contextmanager
def agent_db(root: Path, agent: str = "main"):
    path = root / f"agents/{agent}/agent/openclaw-agent.sqlite"
    new = not path.exists()
    path.parent.mkdir(parents=True, exist_ok=True)
    with contextlib.closing(sqlite3.connect(path)) as c:
        if new:
            c.execute("PRAGMA journal_mode=WAL")
            c.executescript(SCHEMA + "PRAGMA user_version = 38;")
        yield c
        c.commit()


def skill(folder: Path, name: str, text: str = "Use OpenClaw.\n") -> Path:
    return write(folder / "SKILL.md", f"---\nname: {name}\n---\n{text}").parent


CONFIG = {
    "gateway": {"auth": {"token": "s3cret-gateway"}},
    "models": {"providers": {"openai": {"apiKey": "sk-provider-s3cret"}}},
    "env": {"vars": {"FROM_CONFIG": "s3cret-config"}},
    "agents": {"entries": {"main": {"name": "Clara", "default": True}, "dev": {"identity": {"name": "Dev"}}}},
    "bindings": [{"agentId": "dev", "match": {"channel": "telegram", "accountId": "work"}},
                 {"agentId": "dev", "match": {"channel": "slack", "accountId": "*"}}],
    "channels": {
        "telegram": {"botToken": "123456:tg-s3cret", "allowFrom": ["tg:42", 43, "*", "@anna"],
                     "accounts": {"work": {"botToken": {"source": "env", "provider": "default", "id": "WORK_BOT"}}}},
        "discord": {"token": "s3cret-discord"}, "slack": {"botToken": "s3cret-slack"}, "matrix": {"enabled": False},
    },
    "mcp": {"servers": {
        "time": {"command": "uvx", "args": ["mcp-server-time"], "connectionTimeoutMs": 5000, "toolFilter": {"exclude": ["set_*"]}},
        "github": {"command": "npx", "env": {"GITHUB_TOKEN": "s3cret", "LOG": "info"}},
        "notes": {"url": "https://n.example/sse", "transport": "sse", "headers": {"Authorization": "Bearer ${NOTES_TOKEN}"}},
        "vault": {"command": "npx", "env": {"X": {"source": "exec", "provider": "op", "id": "item"}}, "enabled": False},
    }},
}


@pytest.fixture
def oc(tmp_path: Path) -> Path:
    """The current format. The main agent's workspace lies outside the source."""
    root = tmp_path / "me" / ".openclaw"
    main = tmp_path / "me" / "clawd"
    config = json.loads(json.dumps(CONFIG))
    config["agents"]["defaults"] = {"workspace": "~/clawd"}
    config["mcp"]["servers"]["local"] = {"command": "python3", "args": [f"{main}/server.py"]}
    write(root / "openclaw.json", json.dumps(config))
    write(root / ".env", "NOTES_TOKEN=s3cret-notes\nWORK_BOT=654321:work-s3cret\n")
    write(main / "SOUL.md", "I am OpenClaw.\r\nKeep it.")
    write(main / "AGENTS.md", "instructions")
    write(main / "MEMORY.md", MEMORY)
    write(main / "USER.md", "Likes tea.\n")
    write(main / "memory/2026-11-02.md", "# Monday\nrain\n")
    write(main / "memory/2026-11-03-trip.md", "to Rome")
    write(main / "memory/people.md", "# Anna\n")
    write(skill(main / "skills/review", "review") / ".env", "X=1\n")
    skill(main / "skills/group/plan", "plan")
    skill(main / "skills/group/plan/examples", "example")
    skill(main / ".agents/skills/notes", "notes")
    skill(root / "skills/shared", "shared")
    skill(root / "skills/old-review", "review", "the workspace's one is used\n")
    skill(root / "agents/dev/agent/workshop-skills/learned", "learned")
    dev = main / "dev"
    write(dev / "SOUL.md", "I am Dev.")
    skill(dev / "skills/review", "review", "Dev's own\n")
    (root / "state").mkdir()
    with contextlib.closing(sqlite3.connect(root / "state/openclaw.sqlite")) as c:
        c.execute("CREATE TABLE cron_jobs (store_key TEXT, job_id TEXT, name TEXT, agent_id TEXT, owner_agent_id TEXT, job_json TEXT)")
        c.executemany("INSERT INTO cron_jobs VALUES ('s', ?, ?, ?, ?, '{\"token\": \"s3cret\"}')",
                      [("j1", "Morning", None, None), ("j2", "Report", "dev", None), ("j3", "Evening", None, "main")])
        c.commit()
    with agent_db(root) as c:
        add_session(c, "s1", TALK, label="Files")
        add_session(c, "sub", TALK[:1], key="agent:main:subagent:x", at=T + 1)
        add_session(c, "night", TALK[:1], key="cron:j1", at=T + 2)
    with agent_db(root, "dev") as c:
        add_session(c, "s1", TALK[:1], key="agent:dev:main")
    return root


@pytest.fixture
def old(tmp_path: Path) -> Path:
    """The older format, with comments in its settings and transcripts in files."""
    root = tmp_path / "me" / ".clawdbot"
    write(root / "clawdbot.json", """// my settings
{
  agents: {list: [{id: 'Anna', name: "Anna's"}, {id: "dev", workspace: "~/.clawdbot/elsewhere",}], /* two */ },
  mcp: {servers: {"time": {command: 'uvx', "timeout": 0x10,},},},
}
""")
    write(root / "workspace/SOUL.md", "I am Anna.")
    write(root / "elsewhere/SOUL.md", "I am Dev.")
    write(root / "cron/jobs.json", json.dumps({"version": 1, "jobs": [{"id": "a", "name": "Tick", "agentId": "dev"}]}))
    transcript(root, "s1", TALK)
    write(root / "agents/anna/sessions/sessions.json", json.dumps({
        "agent:anna:main": {"sessionId": "s1", "displayName": "Files"}, "cron:nightly": {"sessionId": "night"}}))
    transcript(root, "night", TALK[:1])
    return root


def transcript(root: Path, name: str, events: list[dict], agent: str = "anna", suffix: str = ".jsonl") -> Path:
    return write(root / f"agents/{agent}/sessions/{name}{suffix}", "".join(json.dumps(e) + "\n" for e in [header(name), *events]))


@pytest.fixture
def run(python: Path, tmp_path: Path):  # noqa: F811
    def run(*args, code: int = 0) -> dict:
        shim = tmp_path / "shim"
        shim.mkdir(exist_ok=True)
        p = subprocess.run([python, "-I", "-B", IMPORTER / "nisso_import.py", *map(str, args)], capture_output=True, text=True,
                           env={"HOME": str(shim), "PATH": "/usr/bin:/bin"})
        assert "s3cret" not in p.stdout + p.stderr
        assert p.returncode == code, p.stdout + p.stderr
        assert list(shim.iterdir()) == []
        answer = json.loads(p.stdout)
        assert answer.pop("ok") is (code == 0)
        return answer

    return run


@pytest.fixture
def scan(run, tmp_path: Path):
    return lambda source: run("scan", "--kind", "openclaw", "--source", source, "--work", tmp_path / "work")["agents"]


@pytest.fixture
def stage(run, tmp_path: Path):
    def stage(source: Path, *flags, agent: str = "main", name: str = "stage") -> tuple[Path, dict]:
        out = tmp_path / name
        return out, run("stage", "--kind", "openclaw", "--source", source, "--agent", agent, "--out", out, *flags)

    return stage


@pytest.fixture
def sessions(run, tmp_path: Path):
    def sessions(source: Path, *flags, agent: str = "main") -> tuple[dict, list[dict]]:
        out = tmp_path / "sessions.jsonl"
        answer = run("sessions", "--kind", "openclaw", "--source", source, "--agent", agent, "--work", tmp_path / "work", "--out", out, *flags)
        return answer, [json.loads(line) for line in out.read_text().splitlines()]

    return sessions


def load(path: Path):
    return json.loads(path.read_text())


def entries(out: Path) -> list[dict]:
    return [json.loads(line) for line in (out / "memories/entries.jsonl").read_text().splitlines()]


# --- scan


def test_scan_of_the_current_format(scan, oc):
    main, dev = scan(oc)
    assert main == {
        "id": "main", "main": True, "name": "Clara", "description": "", "has_soul": True,
        "skills": [{"id": i, "name": i, "bundled": False} for i in ("notes", "plan", "review", "shared")],
        "mcp": [
            {"name": "time", "needs_keys": False, "uses_source_path": False},
            {"name": "github", "needs_keys": True, "uses_source_path": False},
            {"name": "notes", "needs_keys": True, "uses_source_path": False},
            {"name": "vault", "needs_keys": True, "uses_source_path": False},
            {"name": "local", "needs_keys": False, "uses_source_path": True},
        ],
        "memories": {"files": 4 + 1 + 3, "nisso": 0},
        "sessions": {"people": 1, "automatic": 2, "people_90d": 1 if time.time() - T / 1000 < 89 * 86_400 else 0},
        "sessions_error": None, "schedules": 2, "tasks": 0, "telegram": True, "channels": ["discord"], "problems": [],
    }
    assert (dev["id"], dev["main"], dev["name"], dev["has_soul"]) == ("dev", False, "Dev", True)
    assert [s["id"] for s in dev["skills"]] == ["learned", "review"]
    assert (dev["schedules"], dev["telegram"], dev["channels"]) == (1, True, ["slack"])
    assert dev["sessions"]["people"] == 1 and dev["memories"]["files"] == 0


def test_scan_of_the_older_format(scan, old):
    anna, dev = scan(old)
    assert (anna["id"], anna["main"], anna["name"], anna["has_soul"]) == ("anna", True, "Anna's", True)
    assert (dev["id"], dev["main"], dev["has_soul"], dev["schedules"]) == ("dev", False, True, 1)
    assert anna["sessions"]["people"] == 1 and anna["sessions"]["automatic"] == 1
    assert [m["name"] for m in anna["mcp"]] == ["time"] and anna["problems"] == dev["problems"] == []


def test_an_agent_only_found_as_a_folder(scan, oc):
    with agent_db(oc, "left") as c:
        add_session(c, "s1", TALK)
    (oc / "agents/empty/agent").mkdir(parents=True)
    with agent_db(oc, "openclaw") as c:
        add_session(c, "setup", TALK)
    assert [a["id"] for a in scan(oc)] == ["main", "dev", "left"]


def test_a_fleet_without_a_default_agent(scan, oc, tmp_path):
    config = load(oc / "openclaw.json")
    del config["agents"]["entries"]["main"]["default"]
    write(oc / "openclaw.json", json.dumps(config))
    write(tmp_path / "me/clawd/main/SOUL.md", "here")
    assert [(a["id"], a["main"], a["has_soul"], a["memories"]["files"]) for a in scan(oc)] == [("main", True, True, 0), ("dev", False, True, 0)]


def test_a_workspace_that_is_gone_is_a_problem(scan, oc):
    config = load(oc / "openclaw.json")
    config["agents"]["entries"]["dev"]["workspace"] = "/Volumes/not there/dev"
    write(oc / "openclaw.json", json.dumps(config))
    assert [a["problems"] for a in scan(oc)] == [[], ["workspace"]]


def test_settings_in_several_files(scan, oc):
    config = load(oc / "openclaw.json")
    write(oc / "parts/agents.json5", json.dumps(config["agents"])[:-1] + ", }")
    config["agents"] = {"$include": "./parts/agents.json5"}
    config["mcp"] = {"$include": ["./gone.json5"]}
    write(oc / "openclaw.json", json.dumps(config))
    main, dev = scan(oc)
    assert main["name"] == "Clara" and main["mcp"] == [] and main["problems"] == ["config"] and main["telegram"] is True


def test_damaged_openclaw_json(scan, sessions, stage, oc):
    write(oc / "openclaw.json", '{"agents": {"entries": s3cret')
    write(oc / "workspace/SOUL.md", "standard place")
    main, dev = scan(oc)
    assert main["problems"] == dev["problems"] == ["config"]
    assert (main["id"], main["main"], main["has_soul"]) == ("main", True, True)
    assert (dev["id"], dev["main"], dev["has_soul"]) == ("dev", False, False)
    assert main["sessions"]["people"] == dev["sessions"]["people"] == 1 and main["schedules"] == 2
    assert sessions(oc)[0]["sessions"] == 1
    assert stage(oc)[1]["problems"] == ["config"]


def test_json5():
    assert load_json5("{a: 'it\\'s', \"b\": [1, +2, .5, 0xF, -3e2,], $c: null, // x }\n 'd': \"/* no */\\\n\\u00e1\\x41\", e1: true}") == {
        "a": "it's", "b": [1, 2, 0.5, 15, -300], "$c": None, "d": "/* no */áA", "e1": True}
    for bad in ("", "{a: }", "{a: b}", "{'a': 1", "{a: 1} /* open"):
        with pytest.raises(ValueError):
            load_json5(bad)


# --- texts


def test_text_is_kept_word_for_word(stage, oc, tmp_path):
    out, answer = stage(oc)
    assert (answer["problems"], answer["left_out"]) == ([], [])
    assert (out / "SOUL.md").read_bytes() == b"I am OpenClaw.\r\nKeep it.\n\ninstructions"
    assert (out / "skills/review/SKILL.md").read_bytes() == (tmp_path / "me/clawd/skills/review/SKILL.md").read_bytes()


SOUL, IDENTITY, AGENTS = b"I am OpenClaw.\r\n", b"\xef\xbb\xbf- **Name:** Clawd\n\n", "  Žluť: use ~/.openclaw".encode()


@pytest.mark.parametrize("files, expected, problems", [
    ({"SOUL.md": SOUL, "IDENTITY.md": IDENTITY, "AGENTS.md": AGENTS}, SOUL + b"\n\n" + IDENTITY + b"\n\n" + AGENTS, []),
    ({"SOUL.md": SOUL}, SOUL, []), ({"IDENTITY.md": IDENTITY}, IDENTITY, []), ({"AGENTS.md": AGENTS}, AGENTS, []),
    ({"SOUL.md": b" \r\n", "IDENTITY.md": b"", "AGENTS.md": AGENTS}, AGENTS, []),
    ({"SOUL.md": SOUL, "IDENTITY.md": b"\xef\xbb\xbf\n", "AGENTS.md": AGENTS}, SOUL + b"\n\n" + AGENTS, []),
    ({"SOUL.md": b"\n", "AGENTS.md": b" "}, None, []), ({}, None, []),
    ({"SOUL.md": SOUL, "IDENTITY.md": b"caf\xe9", "AGENTS.md": AGENTS}, SOUL + b"\n\n" + AGENTS, ["persona"]),
    ({"SOUL.md": b"caf\xe9"}, None, ["persona"]),
])
def test_the_persona_is_the_three_files_joined(scan, stage, oc, tmp_path, files, expected, problems):
    main = tmp_path / "me/clawd"
    for name in ("SOUL.md", "IDENTITY.md", "AGENTS.md"):
        (main / name).unlink(missing_ok=True)
    for name, raw in files.items():
        (main / name).write_bytes(raw)
    out, answer = stage(oc)
    assert ((out / "SOUL.md").read_bytes() if (out / "SOUL.md").exists() else None) == expected
    assert answer["problems"] == problems and answer["not_brought"] == ["telegram_allowed_by_name"]
    agent = scan(oc)[0]
    assert (agent["has_soul"], agent["problems"]) == (expected is not None, problems)


TEMPLATE = """# IDENTITY.md - Who Am I?

- **Name:**
  _(pick something you like)_
- **Creature:** _(AI? robot? familiar? ghost in the machine? something weirder?)_
- **Vibe:** _How do you come across? Sharp? Warm? Chaotic? Calm?_
- **Emoji:** (your signature — pick one that feels right)
"""


@pytest.mark.parametrize("identity, entry, name, description", [
    (TEMPLATE, {}, "dev", ""), ("", {}, "dev", ""),
    ("- **Name:** C-3PO\r\n- **Creature:** *Protocol Droid*\r\n- **Vibe:** Anxious, kind\r\n", {}, "C-3PO", "Protocol Droid, Anxious, kind"),
    ("name: Rex\n* not: a field\nVibe: calm", {}, "Rex", "calm"),
    ("- Name: Rex\n- Creature: owl", {"name": "Dev", "description": " From the settings "}, "Dev", "From the settings"),
    ("- Name: Rex\n- Creature: owl", {"identity": {"name": "Dev", "theme": "helpful"}}, "Dev", "helpful"),
    ("- Creature: " + "x" * 200, {}, "dev", "x" * 200), ("- Creature: " + "x" * 201, {}, "dev", ""),
    ("- Creature: owl", {"description": "two\nlines"}, "dev", ""),
])
def test_name_and_description(scan, stage, oc, tmp_path, identity, entry, name, description):
    write(tmp_path / "me/clawd/dev/IDENTITY.md", identity)
    config = load(oc / "openclaw.json")
    config["agents"]["entries"]["dev"] = entry
    write(oc / "openclaw.json", json.dumps(config))
    agent = scan(oc)[1]
    assert (agent["name"], agent["description"]) == (name, description)
    label = load(stage(oc, agent="dev")[0] / "config.json")
    assert (label["name"], label["description"]) == (name, description)


def test_memory_files_are_byte_identical(stage, oc, tmp_path):
    out, _ = stage(oc)
    names = ["MEMORY.md", "USER.md", "memory/2026-11-02.md", "memory/2026-11-03-trip.md", "memory/people.md"]
    for name in names:
        assert (out / "memories" / name).read_bytes() == (tmp_path / "me/clawd" / name).read_bytes()


def test_memory_entries_lose_nothing(stage, oc):
    out, _ = stage(oc)
    pieces = [e["content"] for e in entries(out) if e["file"] == "MEMORY.md"]
    assert "".join(pieces) == MEMORY and len(pieces) == 4
    assert pieces[3] == "   # Last" and pieces[1].count("|---|---|") == 1 and "# comment" in pieces[1]


def test_a_daily_note_carries_its_date(stage, oc):
    out, _ = stage(oc)
    dated = {e["file"]: e.get("created_at") for e in entries(out)}
    assert [datetime.fromtimestamp(dated[f"memory/{n}.md"]).date().isoformat() for n in ("2026-11-02", "2026-11-03-trip")] == [
        "2026-11-02", "2026-11-03"]
    assert dated["memory/people.md"] is None and dated["MEMORY.md"] is None


@pytest.mark.parametrize("text, count", [
    ("````md\n```\n# no\n```\n# no\n````\n# yes\n", 2), ("~~~\n# no\n```\n# no\n~~~\n# yes", 2), ("```\n# no\n~~~\n# no", 1),
    ("- list\n  ```sh\n  # no\n  ```\n# yes", 2), ("- ```sh\n  # no\n  ```\n# yes", 2), ("> ```\n> # no\n# yes", 1),
    ("```inline``` text\n# yes", 2), ("#hashtag\n####### seven\n    # code\n", 1), ("#\n##\ttab\n", 2), ("\n \n# a\n", 1),
    ("a\r\n# b\r\n\r\n# c\r\n", 3), ("\ufeffintro\n# a", 2), ("", 0), (" \n\n", 0),
])
def test_only_headings_outside_code_cut(text, count):
    pieces = cut_at_headings(text)
    assert len(pieces) == count
    assert "".join(pieces) == (text if text.strip() else "")


def test_notes_in_subfolders_and_other_spellings_come(scan, stage, oc, tmp_path):
    memory = tmp_path / "me/clawd/memory"
    write(memory / "2025/trips/2025-07-01-sea.md", "# Sea\nx\n# Sand\n")
    write(memory / "Old.MD", "old")
    write(memory / "2025/data.json", "{}")
    write(memory / "2025/blank.txt", " \n")
    write(memory / ".obsidian/app.json", "{}")
    write(tmp_path / "private/p.md", "s3cret")
    (memory / "out").symlink_to(tmp_path / "private")
    (memory / "out.md").symlink_to(tmp_path / "private/p.md")
    (memory / "loop").symlink_to(memory)
    (memory / "same.md").symlink_to(memory / "people.md")
    out, answer = stage(oc)
    assert answer["problems"] == []
    assert [n for n in answer["not_brought"] if n.startswith("memory/")] == ["memory/2025/data.json", "memory/out", "memory/out.md"]
    by_file = {}
    for e in entries(out):
        by_file.setdefault(e["file"], []).append(e)
    assert [e["content"] for e in by_file["memory/2025/trips/2025-07-01-sea.md"]] == ["# Sea\nx\n", "# Sand\n"]
    assert datetime.fromtimestamp(by_file["memory/2025/trips/2025-07-01-sea.md"][0]["created_at"]).date().isoformat() == "2025-07-01"
    assert by_file["memory/Old.MD"][0]["content"] == "old" and "memory/same.md" in by_file
    assert (out / "memories/memory/2025/trips/2025-07-01-sea.md").read_bytes() == (memory / "2025/trips/2025-07-01-sea.md").read_bytes()
    assert scan(oc)[0]["memories"]["files"] == len(entries(out)) == 8 + 4


def test_a_linked_memory_folder_is_the_place_itself(stage, oc, tmp_path):
    memory = tmp_path / "me/clawd/memory"
    memory.rename(tmp_path / "synced")
    memory.symlink_to(tmp_path / "synced")
    out, answer = stage(oc)
    assert "memory/people.md" in {e["file"] for e in entries(out)} and not [n for n in answer["not_brought"] if n.startswith("memory")]


def test_a_memory_file_that_is_no_utf8_is_copied_and_named(scan, stage, oc, tmp_path):
    (tmp_path / "me/clawd/MEMORY.md").write_bytes(b"caf\xe9")
    assert scan(oc)[0]["problems"] == ["memories"]
    out, answer = stage(oc)
    assert answer["problems"] == ["memories"] and (out / "memories/MEMORY.md").read_bytes() == b"caf\xe9"
    assert {e["file"] for e in entries(out)} == {"USER.md", "memory/2026-11-02.md", "memory/2026-11-03-trip.md", "memory/people.md"}


# --- skills, MCP servers and the official script


def test_each_agent_gets_its_own_workspace(stage, oc):
    main, _ = stage(oc)
    dev, answer = stage(oc, agent="dev", name="dev")
    assert (answer["problems"], answer["left_out"]) == ([], [])
    assert (dev / "SOUL.md").read_text() == "I am Dev."
    assert sorted(p.name for p in (main / "skills").iterdir()) == ["notes", "plan", "review", "shared"]
    assert sorted(p.name for p in (dev / "skills").iterdir()) == ["learned", "review"]
    assert "Dev's own" in (dev / "skills/review/SKILL.md").read_text()
    assert not (dev / "memories/MEMORY.md").exists()


def test_the_stage_has_the_same_layout_as_the_other_source(stage, oc):
    out, _ = stage(oc)
    assert sorted(p.name for p in out.iterdir()) == ["SOUL.md", "config.json", "cron.json", "memories", "skills", "telegram.json"]
    assert (out / "skills/review/.env").read_text() == "X=1\n" and (out / "skills/plan/examples/SKILL.md").is_file()
    assert all(p.lstat().st_mode & 0o077 == 0 for p in (out, *out.rglob("*")))


@pytest.fixture
def script_runs(monkeypatch):
    """Every run of the official script: its arguments, environment and the text of each file it is given."""
    runs = []
    real = subprocess.run

    def record(command, **kwargs):
        source = Path(command[command.index("--source") + 1])
        given = {p.relative_to(source).as_posix(): p.read_text() for p in source.rglob("*") if p.is_file()}
        runs.append((list(map(str, command)), kwargs, given))
        return real(command, **kwargs)

    monkeypatch.setitem(sys.modules, "hermes_yaml", yaml)
    monkeypatch.setattr(openclaw_source.subprocess, "run", record)
    return runs


def test_the_script_gets_no_persona_memory_or_secret(script_runs, oc, tmp_path):
    out = tmp_path / "stage"
    out.mkdir()
    openclaw_source.open_source(oc).stage("main", out, True)
    [(command, kwargs, given)] = script_runs
    assert command[:3] == [sys.executable, "-I", "-B"] and Path(command[5]).name == "openclaw_to_hermes.py"
    assert command[command.index("--include") + 1] == "skills,shared-skills,mcp-servers"
    assert {"--execute", "--json"} <= set(command) and not {"--migrate-secrets", "--preset", "--overwrite"} & set(command)
    assert Path(kwargs["env"]["HOME"]).is_relative_to(out) and "OPENAI_API_KEY" not in kwargs["env"]
    assert kwargs["stdout"] == kwargs["stderr"] == subprocess.DEVNULL
    assert sorted(given) == ["openclaw.json", "skills/shared/SKILL.md", "workspace/skills/notes/SKILL.md",
                             "workspace/skills/plan/SKILL.md", "workspace/skills/plan/examples/SKILL.md",
                             "workspace/skills/review/.env", "workspace/skills/review/SKILL.md"]
    assert list(json.loads(given["openclaw.json"])) == ["mcp"] and "s3cret" not in "".join(given.values())
    assert not [p for p in out.iterdir() if p.name.startswith(".")]


def test_workspace_outside_the_source_is_read_but_not_by_the_script(script_runs, oc, tmp_path):
    before = tree_hash(tmp_path / "me")
    out = tmp_path / "stage"
    out.mkdir()
    openclaw_source.open_source(oc).stage("main", out, False)
    [(command, _, given)] = script_runs
    assert str(tmp_path / "me") not in " ".join(command) + "".join(given.values())
    assert (out / "SOUL.md").exists() and tree_hash(tmp_path / "me") == before


def test_nothing_of_the_conversion_stays_when_it_fails(monkeypatch, oc, tmp_path):
    out = tmp_path / "stage"
    out.mkdir()
    monkeypatch.setitem(sys.modules, "hermes_yaml", yaml)

    def broken(*args, **kwargs):
        raise subprocess.TimeoutExpired("script", 1)

    monkeypatch.setattr(openclaw_source.subprocess, "run", broken)
    answer = openclaw_source.open_source(oc).stage("main", out, True)
    assert answer["problems"] == ["skills", "config"]
    assert answer["left_out"] == [{"skill": s, "path": "SKILL.md"} for s in ("notes", "plan", "review", "shared")]
    assert sorted(p.name for p in out.iterdir()) == ["SOUL.md", "config.json", "cron.json", "memories", "skills", "telegram.json"]
    assert load(out / "config.json")["mcp_servers"] == {} and not any((out / "skills").iterdir())


@pytest.mark.parametrize("end", ["timeout", "killed", "error"])
def test_a_partly_copied_skill_is_not_called_complete(monkeypatch, script_runs, oc, tmp_path, end):
    main = tmp_path / "me/clawd/skills"
    write(main / "review/docs/a.md", "a")
    write(main / "review/docs/b.md", "whole text")
    (main / "review/link").symlink_to("docs/a.md")
    recorded = openclaw_source.subprocess.run

    def cut_short(command, **kwargs):
        done = recorded(command, **kwargs)
        copied = Path(command[command.index("--target") + 1]) / "skills/openclaw-imports"
        (copied / "review/docs/a.md").unlink()
        (copied / "review/docs/b.md").write_text("whole")
        (copied / "plan/SKILL.md").unlink()
        (copied / "notes/SKILL.md").write_text("---")
        if end == "timeout":
            raise subprocess.TimeoutExpired(command, 1)
        done.returncode = {"killed": -9, "error": 1}[end]
        return done

    monkeypatch.setattr(openclaw_source.subprocess, "run", cut_short)
    out = tmp_path / "stage"
    out.mkdir()
    answer = openclaw_source.open_source(oc).stage("main", out, False)
    assert answer["problems"] == ["skills", "config"]
    assert answer["left_out"] == [
        {"skill": "notes", "path": "SKILL.md"}, {"skill": "plan", "path": "SKILL.md"},
        {"skill": "review", "path": "docs/a.md"}, {"skill": "review", "path": "docs/b.md"}]
    assert sorted(p.name for p in (out / "skills").iterdir()) == ["review", "shared"]
    assert not (out / "skills/review/docs/b.md").exists() and (out / "skills/review/SKILL.md").exists()


def test_a_failed_run_is_a_problem_even_when_everything_is_there(monkeypatch, script_runs, oc, tmp_path):
    recorded = openclaw_source.subprocess.run

    def failed(command, **kwargs):
        done = recorded(command, **kwargs)
        done.returncode = 1
        return done

    monkeypatch.setattr(openclaw_source.subprocess, "run", failed)
    out = tmp_path / "stage"
    out.mkdir()
    answer = openclaw_source.open_source(oc).stage("main", out, False)
    assert answer["problems"] == ["skills", "config"] and answer["left_out"] == []


def test_mcp_settings_without_a_place_are_named(stage, oc):
    config = load(oc / "openclaw.json")
    config["mcp"]["servers"] = {
        "known": {"command": "c", "type": "stdio", "timeout": 3, "sampling": {"enabled": True}, "codex": {}, "note": None},
        "new": {"command": "c", "codex": {"x": "s3cret"}}, "tools": {"command": "c", "toolFilter": {"include": ["a"], "rename": {"a": "b"}}},
        "mixed": {"command": "c", "headers": {"X": "1"}}, "sampling": {"command": "c", "sampling": {"enabled": True, "extra": 1}}}
    write(oc / "openclaw.json", json.dumps(config))
    assert [c for c in stage(oc)[1]["not_brought"] if c.startswith("mcp")] == [f"mcp_fields:{n}" for n in ("new", "tools", "mixed", "sampling")]


def test_mcp_servers_arrive_in_the_engines_form(stage, oc):
    out, _ = stage(oc)
    config = load(out / "config.json")
    assert (config["name"], config["description"], config["toolsets"]) == ("Clara", "", None)
    assert {n: s for n, s in config["mcp_servers"].items() if n != "local"} == {
        "time": {"command": "uvx", "args": ["mcp-server-time"], "connect_timeout": 5, "tools": {"exclude": ["set_*"]}},
        "github": {"command": "npx", "env": {"GITHUB_TOKEN": None, "LOG": "info"}},
        "notes": {"url": "https://n.example/sse", "headers": {"Authorization": None}, "transport": "sse"},
        "vault": {"command": "npx", "env": {"X": None}, "enabled": False},
    }
    assert config["missing_keys"] == {"github": ["env.GITHUB_TOKEN"], "notes": ["headers.Authorization"], "vault": ["env.X"]}


def test_secret_mcp_value_never_printed(stage, scan, oc):
    scan(oc)  # `run` looks for the secrets in everything that was printed.
    out, _ = stage(oc)
    assert not [p for p in out.rglob("*") if p.is_file() and b"s3cret" in p.read_bytes()]


def test_with_keys_the_servers_have_theirs_and_no_other_key_comes(stage, oc):
    out, _ = stage(oc, "--with-keys")
    config = load(out / "config.json")
    assert config["mcp_servers"]["github"]["env"]["GITHUB_TOKEN"] == "s3cret"
    assert config["mcp_servers"]["notes"]["headers"]["Authorization"] == "Bearer s3cret-notes"
    assert config["secret_places"] == {"github": ["env.GITHUB_TOKEN"], "notes": ["headers.Authorization"], "vault": ["env.X"]}
    assert config["missing_keys"] == {"vault": ["env.X"]}  # it stands in a password manager
    everything = b"".join(p.read_bytes() for p in out.rglob("*") if p.is_file())
    assert not [s for s in (b"gateway", b"sk-provider", b"s3cret-discord", b"s3cret-slack", b"s3cret-config") if s in everything]


def test_odd_values_go_through_the_script_unchanged(stage, oc):
    odd = {"on": ["yes", "007", "C:\\\\a " + "long word " * 30 + "\\\\ end", "é\u2028\n", "nisso:0"], "x: y": {"a": "1"}}
    config = load(oc / "openclaw.json")
    config["mcp"]["servers"] = {"off": {"command": "~", "args": odd["on"], "env": odd["x: y"]}, "1": {"command": "c", "cwd": "", "tools": {}}}
    write(oc / "openclaw.json", json.dumps(config))
    config["mcp"]["servers"]["1"]["env"] = {"PORT": 80, "ON": True}
    write(oc / "openclaw.json", json.dumps(config))
    out, answer = stage(oc)
    assert answer["problems"] == []
    assert load(out / "config.json")["mcp_servers"] == {"off": {"command": "~", "args": odd["on"], "env": odd["x: y"]}, "1": {"command": "c", "env": {"PORT": "80", "ON": "true"}}}


def test_one_damaged_server_hides_no_other(scan, stage, oc):
    config = load(oc / "openclaw.json")
    config["mcp"]["servers"] = {"a": "s3cret", "b": {"command": "x", "tools": ["s3cret"]}, "c": {"enabled": True}, "good": {"command": "x"}}
    write(oc / "openclaw.json", json.dumps(config))
    assert [m["name"] for m in scan(oc)[0]["mcp"]] == ["good"] and scan(oc)[0]["problems"] == ["config"]
    out, answer = stage(oc)
    assert list(load(out / "config.json")["mcp_servers"]) == ["good"] and answer["problems"] == ["config"]
    assert (out / "skills/review/SKILL.md").exists()


def test_links_in_a_skill_stay_links_and_lead_nowhere_else(stage, oc, tmp_path):
    folder = tmp_path / "me/clawd/skills/linked"
    write(folder / "docs/real.md", "---\nname: linked\n---\n")
    write(tmp_path / "private.txt", "not part of the skill")
    (folder / "SKILL.md").symlink_to("docs/real.md")
    (folder / "again").symlink_to(folder)
    (folder / "docs/up").symlink_to(folder / "docs")
    (folder / "out").symlink_to(tmp_path / "private.txt")
    out, answer = stage(oc)
    assert (answer["problems"], answer["left_out"]) == ([], [{"skill": "linked", "path": "out"}])
    copy = out / "skills/linked"
    assert sorted(p.name for p in copy.iterdir()) == ["SKILL.md", "again", "docs"]
    assert [os.readlink(copy / n) for n in ("SKILL.md", "again", "docs/up")] == ["docs/real.md", ".", "."]


def test_two_skills_in_folders_of_the_same_name(scan, stage, oc, tmp_path):
    skill(tmp_path / "me/clawd/skills/other/Plan", "second plan")
    assert [(s["id"], s["name"]) for s in scan(oc)[0]["skills"]] == [
        ("Plan-2", "second plan"), ("notes", "notes"), ("plan", "plan"), ("review", "review"), ("shared", "shared")]
    out, _ = stage(oc)
    assert "second plan" in (out / "skills/Plan-2/SKILL.md").read_text()


# --- schedules, Telegram


def test_schedules_are_only_named(stage, oc):
    out, _ = stage(oc)
    assert load(out / "cron.json") == {"jobs": [], "missing_keys": {}, "missing_scripts": [], "importable": False, "names": ["Morning", "Evening"]}


def test_jobs_of_both_places_count_once(scan, oc):
    write(oc / "cron/jobs.json", json.dumps({"jobs": [{"id": "j1", "name": "Morning"}, {"id": "j9", "name": "Not moved yet"}]}))
    assert scan(oc)[0]["schedules"] == 3
    write(oc / "state/openclaw.sqlite", "s3cret" * 1000)
    main = scan(oc)[0]
    assert main["problems"] == ["config", "cron"] and main["schedules"] == 2 and main["sessions"]["people"] == 1


def test_telegram_token_and_allowed_people(stage, oc):
    env = {"TELEGRAM_BOT_TOKEN": None, "TELEGRAM_ALLOWED_USERS": "42,43"}
    out, _ = stage(oc)
    assert load(out / "telegram.json") == {"env": env, "missing_keys": ["TELEGRAM_BOT_TOKEN"]}
    out, _ = stage(oc, "--with-keys", name="keys")
    assert load(out / "telegram.json") == {"env": {**env, "TELEGRAM_BOT_TOKEN": "123456:tg-s3cret"}, "missing_keys": []}
    out, _ = stage(oc, "--with-keys", agent="dev", name="dev")
    assert load(out / "telegram.json")["env"]["TELEGRAM_BOT_TOKEN"] == "654321:work-s3cret"


@pytest.mark.parametrize("telegram, env, has, channels", [
    ({"tokenFile": "~/.openclaw/tg"}, "", True, []), ({"tokenFile": "~/gone"}, "", False, ["telegram"]),
    (None, "TELEGRAM_BOT_TOKEN=1:s3cret", True, []), ({"enabled": True}, "", False, []),
    ({"botToken": "$TG"}, "TG=1:s3cret", True, []), ({"botToken": {"source": "store", "id": "TG"}}, "TG=1:s3cret", False, ["telegram"]),
    ({"accounts": {"b": {"enabled": False, "botToken": "2:s3cret"}}}, "", True, []),
])
def test_where_a_telegram_token_can_stand(scan, oc, telegram, env, has, channels):
    write(oc / "tg", "1:s3cret\n")
    write(oc / ".env", env)
    write(oc / "openclaw.json", json.dumps({"channels": {"telegram": telegram}}))
    main = scan(oc)[0]
    assert (main["telegram"], main["channels"]) == (has, channels)


def test_a_binding_of_one_chat_does_not_move_the_bot(scan, oc):
    config = load(oc / "openclaw.json")
    config["bindings"] = [{"agentId": "dev", "match": {"channel": "telegram", "peer": {"kind": "direct", "id": "42"}}}]
    del config["channels"]["telegram"]["accounts"]
    write(oc / "openclaw.json", json.dumps(config))
    assert [a["telegram"] for a in scan(oc)] == [True, False]


# --- what stays behind


def test_what_is_not_brought_is_named(stage, oc, tmp_path):
    main = tmp_path / "me/clawd"
    for name in ("HEARTBEAT.md", "my notes.md", "BOOTSTRAP.md"):
        write(main / name, "s3cret")
    write(main / "TOOLS.md", " \r\n\n")
    write(main / "data.txt", "x")
    (main / "folder.md").mkdir()
    config = load(oc / "openclaw.json")
    config["mcp"]["servers"]["notes"]["oauth"] = {"clientId": "s3cret"}
    config["mcp"]["servers"]["time"]["oauth"] = {}
    config["channels"]["telegram"]["accounts"]["third"] = {"botToken": "9:s3cret", "enabled": False}
    write(oc / "openclaw.json", json.dumps(config))
    assert stage(oc)[1]["not_brought"] == [
        "HEARTBEAT.md", "my notes.md", "mcp_oauth:notes", "telegram_second_bot", "telegram_allowed_by_name"]
    # The other agent has its own files and one bot; the servers and the allowed people are everyone's.
    assert stage(oc, agent="dev", name="dev")[1]["not_brought"] == ["mcp_oauth:notes", "telegram_allowed_by_name"]


def allowed(out: Path) -> str | None:
    return load(out / "telegram.json")["env"].get("TELEGRAM_ALLOWED_USERS")


def test_people_paired_with_the_bot_come(stage, oc):
    write(oc / "credentials/telegram-default-allowFrom.json", json.dumps({"version": 1, "allowFrom": ["77", "tg:42", 78]}))
    write(oc / "credentials/telegram-allowFrom.json", json.dumps({"allowFrom": ["79"]}))
    write(oc / "credentials/telegram-work-allowFrom.json", json.dumps({"allowFrom": ["80", "@bela"]}))
    with contextlib.closing(sqlite3.connect(oc / "state/openclaw.sqlite")) as c:
        c.execute("CREATE TABLE channel_pairing_allow_entries (channel_key TEXT, account_id TEXT, entry TEXT, sort_order INTEGER)")
        c.executemany("INSERT INTO channel_pairing_allow_entries VALUES (?, ?, ?, 0)",
                      [("telegram", "default", "81"), ("telegram", "work", "82"), ("discord", "default", "83")])
        c.commit()
    config = load(oc / "openclaw.json")
    config["channels"]["telegram"]["allowFrom"] = [42]
    write(oc / "openclaw.json", json.dumps(config))
    out, answer = stage(oc)
    assert allowed(out) == "42,77,78,79,81" and "telegram_allowed_by_name" not in answer["not_brought"]
    out, answer = stage(oc, agent="dev", name="dev")
    assert allowed(out) == "42,80,82" and "telegram_allowed_by_name" in answer["not_brought"]
    # With a fixed list OpenClaw does not look at who paired, so neither may the new bot.
    config["channels"]["telegram"]["dmPolicy"] = "allowlist"
    write(oc / "openclaw.json", json.dumps(config))
    assert allowed(stage(oc, name="fixed")[0]) == "42"


def test_a_damaged_list_of_paired_people_costs_only_itself(stage, oc):
    write(oc / "credentials/telegram-default-allowFrom.json", "s3cret{")
    out, answer = stage(oc)
    assert allowed(out) == "42,43" and answer["problems"] == ["config"]


@pytest.mark.parametrize("more, named", [
    ({"groupAllowFrom": [42]}, True), ({"groups": {"-100": {}}}, True), ({"groupAllowFrom": [], "groups": {}}, False),
    ({"accounts": {"default": {"groupAllowFrom": ["42"]}}}, True)])
def test_telegram_groups_are_named(stage, oc, more, named):
    write(oc / "openclaw.json", json.dumps({"channels": {"telegram": {"botToken": "1:s3cret", "allowFrom": [42], **more}}}))
    assert stage(oc)[1]["not_brought"] == (["telegram_groups"] if named else [])


def test_skills_outside_the_install_are_named(stage, old, tmp_path):
    write(tmp_path / "me/.agents/skills/group/mine/SKILL.md", "s3cret")
    (tmp_path / "me/lib/empty").mkdir(parents=True)
    config = {"skills": {"load": {"extraDirs": ["~/lib", "~/gone", "~/.clawdbot/workspace/skills"]}}}
    skill(old / "workspace/skills/own", "own")
    write(old / "clawdbot.json", json.dumps(config))
    assert stage(old)[1]["not_brought"] == ["personal_skills"]
    skill(tmp_path / "me/lib/one", "one")
    assert stage(old, name="two")[1]["not_brought"] == ["extra_skills", "personal_skills"]


@pytest.mark.parametrize("store, named", [
    ("~/elsewhere/{agentId}/sessions.json", True), ("~/.clawdbot/agents/{agentId}/sessions/sessions.json", False), (None, False)])
def test_conversations_kept_elsewhere_are_named(stage, old, store, named):
    write(old / "clawdbot.json", json.dumps({"session": {"store": store}}))
    assert stage(old)[1]["not_brought"] == (["session_store"] if named else [])


def test_channels_set_up_only_by_variables_are_listed(scan, oc):
    write(oc / ".env", "MSTEAMS_APP_ID=x\nMATRIX_ACCESS_TOKEN=s3cret\nDISCORD_BOT_TOKEN=s3cret\nLINE_CHANNEL_SECRET=s3cret\n")
    main, dev = scan(oc)
    assert main["channels"] == ["discord", "teams"] and dev["channels"] == ["slack", "telegram"]  # matrix is switched off


def test_nothing_is_named_when_everything_came(stage, old):
    write(old / "workspace/MEMORY.md", "# a")
    write(old / "workspace/USER.md", "b")
    assert stage(old, agent="anna")[1] == {"problems": [], "left_out": [], "not_brought": []}


def test_accounts_that_share_a_token_are_one_bot(stage, oc):
    write(oc / "openclaw.json", json.dumps({"channels": {"telegram": {"botToken": "1:s3cret", "allowFrom": [42], "accounts": {"a": {}, "b": {}}}}}))
    assert stage(oc)[1]["not_brought"] == []


def test_two_bots_whose_tokens_cannot_be_read_are_still_two(stage, oc):
    accounts = {"a": {"tokenFile": "~/gone-1"}, "b": {"tokenFile": "~/gone-2"}}
    write(oc / "openclaw.json", json.dumps({"bindings": [{"agentId": "main", "match": {"channel": "telegram", "accountId": "*"}}],
                                            "channels": {"telegram": {"accounts": accounts}}}))
    out, answer = stage(oc, "--with-keys")
    assert answer["not_brought"] == ["telegram_second_bot"]
    assert load(out / "telegram.json") == {"env": {"TELEGRAM_BOT_TOKEN": None}, "missing_keys": ["TELEGRAM_BOT_TOKEN"]}


# --- conversations


def check_talk(line: dict) -> None:
    assert [m["role"] for m in line["messages"]] == ["user", "assistant", "tool", "assistant"]
    user, asks, result, answer = line["messages"]
    assert user["content"] == "Žluťoučký  look" and user["timestamp"] == T / 1000 + 1
    assert asks["content"] == "checking" and asks["reasoning"] == "hm" and asks["finish_reason"] == "tool_calls"
    assert asks["tool_calls"] == [{"id": "c1", "type": "function", "function": {"name": "read", "arguments": '{"path": "/x"}'}}]
    assert (result["tool_call_id"], result["tool_name"], result["content"]) == ("c1", "read", "file body " * 200)
    assert answer["content"] == "done\nthen" and line["title"] == "Files" and line["source"] == "openclaw"


def test_sessions_from_sqlite_with_compressed_events(sessions, oc):
    answer, [line] = sessions(oc)
    assert answer == {"sessions": 1, "messages": 4, "failed": []}
    assert line["id"] == "openclaw-main-s1" and line["started_at"] == T / 1000 and line["_unmapped"] == 0
    check_talk(line)
    assert sessions(oc, agent="dev")[1][0]["id"] == "openclaw-dev-s1"


def test_sessions_from_jsonl(sessions, old):
    answer, [line] = sessions(old, agent="anna")
    assert answer == {"sessions": 1, "messages": 4, "failed": []}
    assert line["id"] == "openclaw-anna-s1" and line["started_at"] == datetime.fromisoformat("2026-11-23T14:26:40+00:00").timestamp()
    check_talk(line)


def test_automatic_runs_only_when_asked(sessions, oc, old):
    assert [(s["id"][14:], s["source"]) for s in sessions(oc, "--automatic")[1]] == [("s1", "openclaw"), ("sub", "subagent"), ("night", "cron")]
    assert sorted((s["id"][14:], s["source"]) for s in sessions(old, "--automatic", agent="anna")[1]) == [("night", "cron"), ("s1", "openclaw")]


def test_since_goes_by_last_activity(sessions, oc, old):
    assert sessions(oc, "--since", T / 1000 + 3)[0]["sessions"] == 1 and sessions(oc, "--since", T / 1000 + 9)[0]["sessions"] == 0
    assert sessions(old, "--since", T / 1000 + 3, agent="anna")[0]["sessions"] == 1
    assert sessions(old, "--since", T / 1000 + 9, agent="anna")[0]["sessions"] == 0


def test_only_the_active_branch(sessions, oc, old):
    branched = [*TALK[:1], said(2, role="assistant", content="first try"), said(3, parent=1, role="assistant", content="second try"),
                said(4, role="user", content="good")]
    expected = ["Žluťoučký  look", "second try", "good"]
    with agent_db(oc) as c:
        add_session(c, "b", branched, active=[1, 3, 4], at=T + 9)
        add_session(c, "not-indexed", branched, active=[], at=T + 10)
    transcript(old, "b", branched)
    for lines in (sessions(oc)[1][1:], [s for s in sessions(old, agent="anna")[1] if s["id"].endswith("-b")]):
        assert lines and all([m["content"] for m in s["messages"]] == expected for s in lines)


def test_the_leaf_control_chooses_the_branch():
    first, second = said(1, role="user", content="a"), said(2, role="assistant", content="b")
    leaf = {"type": "leaf", "id": "l", "parentId": "e2", "targetId": "e1"}
    after = {"type": "message", "id": "e5", "parentId": "l", "message": {"role": "user", "content": "c"}}
    side = {**said(6, parent=5, role="user", content="side"), "appendMode": "side"}
    assert [e["id"] for e in active_branch([header("x"), first, second, leaf])] == ["e1"]
    assert [e["id"] for e in active_branch([header("x"), first, second, leaf, after, side])] == ["e1", "e5"]
    flat = [{"type": "message", "message": {}}, {"type": "message", "id": "x", "message": {}}]
    assert active_branch([header("x"), *flat]) == flat


UNKNOWN = [{"type": "hologram", "id": "u", "parentId": "e1"}, {"type": "compaction", "id": "u", "parentId": "e1", "summary": "s"},
           said(2, role="bashExecution", command="ls"), said(2, role="user", display=False, content="internal"),
           said(2, role="user", content=parts("look", {"type": "image", "data": "AAAA"}))]


@pytest.mark.parametrize("event", UNKNOWN)
def test_unknown_event_is_counted(sessions, oc, event):
    with agent_db(oc) as c:
        add_session(c, "u", [*TALK[:1], event], at=T + 9)
    line = sessions(oc)[1][1]
    assert line["_unmapped"] == 1 and "internal" not in json.dumps(line)
    assert [m["content"] for m in line["messages"]] == ["Žluťoučký  look"] + (["look"] if event is UNKNOWN[4] else [])


def test_a_damaged_conversation_fails_alone(sessions, oc):
    with agent_db(oc) as c:
        add_session(c, "bad", TALK, at=T + 9)
        c.execute("UPDATE transcript_events SET event_zstd = x'00' WHERE session_id = 'bad' AND event_zstd IS NOT NULL")
        add_session(c, "good", TALK, at=T + 10)
    answer, lines = sessions(oc)
    assert answer["failed"] == ["openclaw-main-bad"] and [s["id"] for s in lines] == ["openclaw-main-s1", "openclaw-main-good"]


def test_a_conversation_moved_to_cold_storage_is_named(sessions, scan, oc):
    with agent_db(oc) as c:
        add_session(c, "cold", TALK, at=T + 9)
        c.executescript("DELETE FROM transcript_events WHERE session_id = 'cold'; DELETE FROM session_transcript_active_events"
                        " WHERE session_id = 'cold'; CREATE TABLE session_transcript_cold_archives (session_id TEXT);"
                        "INSERT INTO session_transcript_cold_archives VALUES ('cold');")
        c.execute("INSERT INTO session_windows VALUES ('empty', 'k', 1, 1, 1, NULL, NULL)")
    assert scan(oc)[0]["sessions"]["people"] == 2
    assert sessions(oc)[0]["failed"] == ["openclaw-main-cold"]


def test_transcript_files_of_earlier_conversations_count_and_deleted_ones_do_not(sessions, old):
    transcript(old, "r1", TALK[:1], suffix=".jsonl.reset.2026-11-24T10-00-00.000Z")
    transcript(old, "s1", TALK[:1], suffix=".jsonl.reset.2026-11-25T10-00-00.000Z")
    packed = transcript(old, "r2", TALK[:1], suffix=".jsonl.reset.2026-11-26T10-00-00.000Z.zst")
    packed.write_bytes(zstd.compress(packed.read_bytes()))
    for suffix in (".jsonl.deleted.2026-11-24T10-00-00.000Z", ".trajectory.jsonl", ".jsonl.bak-1-2", ".jsonl.lock"):
        transcript(old, "x", TALK[:1], suffix=suffix)
    transcript(old, "only-a-header", [])
    with open(transcript(old, "cut", TALK[:1]), "a") as f:
        f.write('{"type": "message", "id": "e2", "par')
    lines = sessions(old, agent="anna")[1]
    assert sorted(s["id"].removeprefix("openclaw-anna-") for s in lines) == ["cut", "r1", "r2", "s1", "s1-2"]
    assert next(s for s in lines if s["id"].endswith("cut"))["_unmapped"] == 1


def test_files_next_to_a_database_bring_only_what_it_lacks(sessions, scan, oc):
    transcript(oc, "s1", TALK, agent="main")
    transcript(oc, "older", TALK, agent="main")
    assert sorted(s["id"] for s in sessions(oc)[1]) == ["openclaw-main-older", "openclaw-main-s1"]
    assert scan(oc)[0]["sessions"]["people"] == 2


def test_a_database_that_only_holds_sign_ins(sessions, old):
    path = old / "agents/anna/agent/openclaw-agent.sqlite"
    path.parent.mkdir()
    with contextlib.closing(sqlite3.connect(path)) as c:
        c.execute("CREATE TABLE auth_profile_store (x TEXT)")
        c.commit()
    assert sessions(old, agent="anna")[0]["sessions"] == 1


def test_a_message_whose_text_is_gone_is_counted(sessions, oc):
    with agent_db(oc) as c:
        add_session(c, "hole", TALK, at=T + 9)
        c.execute("DELETE FROM transcript_events WHERE session_id = 'hole' AND seq = 4")
    line = sessions(oc)[1][1]
    assert len(line["messages"]) == 3 and line["_unmapped"] == 1


@pytest.mark.parametrize("change, error", [("PRAGMA user_version = 39", "newer_schema"), ("", "unreadable"), (None, "unreadable")])
def test_a_damaged_database_does_not_hide_the_files(scan, sessions, oc, change, error):
    if change is None:
        for p in (oc / "agents/main/agent").iterdir():
            p.unlink()
        write(oc / "agents/main/agent/openclaw-agent.sqlite", "no database" * 1000)
    else:
        with agent_db(oc) as c:
            c.executescript("ALTER TABLE transcript_events RENAME TO t2;" + change)
    transcript(oc, "older", TALK, agent="main")
    main = scan(oc)[0]
    assert main["sessions_error"] == error and main["sessions"]["people"] == 1
    answer, lines = sessions(oc)
    assert answer == {"sessions": 1, "messages": 4, "failed": [], "sessions_error": error}
    assert [s["id"] for s in lines] == ["openclaw-main-older"]


def test_an_agent_folder_with_another_spelling(scan, sessions, old):
    transcript(old, "x", TALK, agent="Foo Bar")
    transcript(old, "r", TALK, agent="only-reset", suffix=".jsonl.reset.2026-11-24T10-00-00.000Z")
    (old / "agents/anna").rename(old / "agents/a-n-n-a")
    (old / "agents/a-n-n-a").rename(old / "agents/ANNA")
    agents = scan(old)
    assert [(a["id"], a["sessions"]["people"]) for a in agents] == [("anna", 1), ("dev", 0), ("foo-bar", 1), ("only-reset", 1)]
    assert sessions(old, agent="foo-bar")[1][0]["id"] == "openclaw-foo-bar-x"
    assert sessions(old, agent="only-reset")[0]["sessions"] == 1


@pytest.mark.parametrize("change, error", [
    ("ALTER TABLE transcript_events RENAME TO t2; PRAGMA user_version = 39", "newer_schema"),
    ("ALTER TABLE transcript_events RENAME TO t2", "unreadable"), ("PRAGMA user_version = 39", None),
    ("ALTER TABLE session_nodes RENAME TO n2", None),
    ("UPDATE session_windows SET created_at = 's3cret', started_at = x'ff'", None),
])
def test_another_schema(scan, sessions, run, oc, tmp_path, change, error):
    with agent_db(oc) as c:
        c.executescript(change)
    main, dev = scan(oc)
    assert main["sessions_error"] == error and main["sessions"]["people"] == (0 if error else 1)
    assert len(main["skills"]) == 4 and main["problems"] == [] and dev["sessions"]["people"] == 1
    if error:
        assert run("sessions", "--kind", "openclaw", "--source", oc, "--agent", "main", "--work", tmp_path / "work",
                   "--out", tmp_path / "x", code=1) == {"error": error}
    else:
        assert sessions(oc)[0]["sessions"] == 1


def test_the_unfinished_file_of_another_helper_is_left_alone(sessions, oc, tmp_path):
    other = tmp_path / "sessions.jsonl.part"
    other.write_text("of a helper that was left behind")
    sessions(oc)
    assert other.read_text() == "of a helper that was left behind"
    assert sorted(p.name for p in tmp_path.glob("sessions.jsonl*")) == ["sessions.jsonl", "sessions.jsonl.part"]


def test_a_session_id_the_app_cannot_take_is_made_plain(sessions, oc):
    with agent_db(oc) as c:
        add_session(c, "a b/c", TALK, at=T + 9)
        add_session(c, "a_b/c", TALK, at=T + 10)
    ids = [s["id"] for s in sessions(oc)[1]]
    assert len(set(ids)) == 3 and all(SESSION_ID.fullmatch(i) for i in ids)


# --- the source


def test_source_is_byte_identical(scan, stage, sessions, oc, tmp_path):
    before = tree_hash(tmp_path / "me")
    scan(oc)
    stage(oc, "--with-keys")
    stage(oc, agent="dev", name="dev")
    sessions(oc, "--automatic")
    assert tree_hash(tmp_path / "me") == before
    assert list((tmp_path / "work").iterdir()) == []


def test_a_workspace_is_never_written_into(run, oc, tmp_path):
    before = tree_hash(tmp_path / "me")
    for out in (tmp_path / "me/clawd/new", tmp_path / "me/clawd/dev/new"):
        assert run("stage", "--kind", "openclaw", "--source", oc, "--agent", "main", "--out", out, code=1) == {"error": "bad_path"}
    assert tree_hash(tmp_path / "me") == before


def test_an_agent_folder_outside_is_never_written_into(run, oc, tmp_path):
    outside = tmp_path / "me/agent-dev"
    (oc / "agents/dev/agent").rename(outside)
    config = load(oc / "openclaw.json")
    config["agents"]["entries"]["dev"]["agentDir"] = str(outside)
    write(oc / "openclaw.json", json.dumps(config))
    before = tree_hash(tmp_path / "me")
    assert run("stage", "--kind", "openclaw", "--source", oc, "--agent", "main", "--out", outside / "new", code=1) == {"error": "bad_path"}
    assert tree_hash(tmp_path / "me") == before


def test_the_home_folder_can_be_the_workspace(scan, oc, tmp_path):
    config = load(oc / "openclaw.json")
    config["agents"]["entries"]["dev"]["workspace"] = str(tmp_path / "shim")  # HOME during the run
    write(oc / "openclaw.json", json.dumps(config))
    (tmp_path / "shim").mkdir()
    assert openclaw_source.open_source(oc).other_folders[::2] == [tmp_path / "me/clawd", tmp_path / "shim"]
    assert [a["id"] for a in scan(oc)] == ["main", "dev"]


def test_unknown_agent(run, oc, tmp_path):
    assert run("stage", "--kind", "openclaw", "--source", oc, "--agent", "../x", "--out", tmp_path / "o", code=1) == {"error": "no_agent"}
