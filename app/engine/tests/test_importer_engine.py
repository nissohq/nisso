"""The import helper on a Hermes Agent install, run as the app runs it: `-I -B`, on a venv whose .pth brings the engine.

The engine is not in this environment. Two constants and PyYAML stand in for it here; `sessions`, which needs the real one, is in
engine-tests/test_importer_sessions.py."""

from __future__ import annotations

import contextlib
import hashlib
import json
import os
import sqlite3
import subprocess
import sys
import time
from pathlib import Path

import pytest
import yaml

IMPORTER = Path(__file__).resolve().parents[1] / "importer"
sys.path.insert(0, str(IMPORTER))

import import_shared  # noqa: E402
from import_shared import Refused, is_secret_text, parse_env, query_source, settle_secrets  # noqa: E402
from nisso_import import AUTOMATIC, copy_database  # noqa: E402

NOW = time.time()
RETIRED = "gateway.retired_session.v1."
SCHEMA = """
CREATE TABLE schema_version (version INTEGER NOT NULL);
CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT NOT NULL, parent_session_id TEXT, started_at REAL NOT NULL,
  last_activity_at REAL);
CREATE TABLE messages (id INTEGER PRIMARY KEY, session_id TEXT, content TEXT, timestamp REAL NOT NULL);
CREATE INDEX idx_messages_session ON messages(session_id, timestamp);
"""


def days_ago(n: float) -> float:
    return NOW - n * 86_400


def write(path: Path, text: str) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(text.encode())
    return path


def make_db(path: Path, sessions, version: int = 34, journal: str = "WAL") -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with contextlib.closing(sqlite3.connect(path)) as c:
        c.execute(f"PRAGMA journal_mode={journal}")
        c.executescript(SCHEMA)
        c.execute("INSERT INTO schema_version VALUES (?)", (version,))
        for sid, source, started, newest in sessions:
            c.execute("INSERT INTO sessions VALUES (?, ?, NULL, ?, NULL)", (sid, source, started))
            c.execute("INSERT INTO messages (session_id, content, timestamp) VALUES (?, 'hi', ?)", (sid, newest))
        c.commit()


def shipped_hash(folder: Path) -> str:
    md5 = hashlib.md5()
    for p in sorted(folder.rglob("*")):
        if p.is_file():
            md5.update(str(p.relative_to(folder)).encode() + p.read_bytes())
    return md5.hexdigest()


def tree_hash(root: Path) -> dict[str, tuple]:
    out = {}
    for p in sorted(root.rglob("*")):
        st = p.lstat()
        body = os.readlink(p) if p.is_symlink() else p.read_bytes() if p.is_file() else None
        out[str(p.relative_to(root))] = (st.st_mode, st.st_mtime_ns, body)
    return out


@pytest.fixture(scope="session")
def python(tmp_path_factory) -> Path:
    """An interpreter laid out like the core pack's: a venv, and a .pth that names the engine's folder."""
    base = tmp_path_factory.mktemp("core")
    write(base / "engine/persistence/sqlite/_schema_ddl.py", "SCHEMA_VERSION = 34\n")
    write(base / "engine/persistence/sqlite/conversation/_store/retirement.py", f"RETIRED_PREFIX = {RETIRED!r}\n")
    write(base / "engine/hermes_yaml.py", "from yaml import safe_load\n")
    subprocess.run([sys.executable, "-m", "venv", "--without-pip", str(base / "venv")], check=True)
    [site] = (base / "venv" / "lib").glob("python3.*/site-packages")
    (site / "hermes-agent.pth").write_text(f"{base / 'engine'}\n{Path(yaml.__file__).parents[1]}\n")
    return base / "venv" / "bin" / "python3"


@pytest.fixture
def home(tmp_path: Path) -> Path:
    home = tmp_path / "old" / "home"
    write(home / "SOUL.md", "I am Hermes Agent.\r\nKeep this — word for word.\n")
    write(home / "profile.yaml", "display_name: Anna\ndescription: Helps.\n")
    write(home / ".env", "OPENAI_API_KEY=sk-provider-s3cret\nexport TELEGRAM_BOT_TOKEN='123456:tg-s3cret'\n"
                         "TELEGRAM_ALLOWED_USERS=42,43 # me\nNOTION_TOKEN=\"notion-s3cret\"\n")
    write(home / "config.yaml", f"""
model: {{default: big, api_key: s3cret-model}}
platform_toolsets: {{cli: [web, file]}}
mcp_servers:
  time: {{command: uvx, args: [mcp-server-time]}}
  github: {{command: npx, env: {{GITHUB_PERSONAL_ACCESS_TOKEN: s3cret, LOG: info}}}}
  notion: {{url: "https://n.example/mcp", headers: {{Authorization: "Bearer ${{NOTION_TOKEN}}"}}}}
  local: {{command: python3, args: ["{home}/scripts/server.py"]}}
""")
    write(home / "memories/MEMORY.md", "First.\n§\nSecond § line\n\n  two \n§\n\n")
    write(home / "memories/USER.md", "Likes tea.")
    skills = home / "skills"
    write(skills / "dev/review/SKILL.md", "---\nname: code-review\n---\nOriginal\n")
    write(skills / "dev/plan/SKILL.md", "---\nname: plan\n---\nOriginal\n")
    write(skills / ".bundled_manifest", "".join(
        f"{name}:{shipped_hash(skills / path)}\n" for name, path in (("code-review", "dev/review"), ("plan", "dev/plan"))))
    write(skills / "dev/plan/SKILL.md", "---\nname: plan\n---\nMine now\n")
    write(skills / "own/SKILL.md", "---\nname: own\n---\nMine\n")
    write(skills / "own/templates/SKILL.md", "only a template\n")
    write(skills / ".archive/gone/SKILL.md", "---\nname: gone\n---\n")
    write(home / "cron/jobs.json", json.dumps({"jobs": [
        {"id": "a1", "name": "Morning", "prompt": "Use token: none", "schedule": {"kind": "cron", "expr": "0 8 * * *"},
         "monitor_url": "https://u:s3cret@m.example/"}]}))
    write(home / "hindsight/config.json", json.dumps(
        {"api_url": "http://127.0.0.1:8888", "bank_id": "anna", "api_key": "s3cret", "llm_api_key": "s3cret"}))
    make_db(home / "state.db", [
        ("p-new", "desktop", days_ago(200), days_ago(3)), ("p-old", "telegram", days_ago(200), days_ago(199)),
        ("c1", "cron", days_ago(1), days_ago(1)), ("k1", "kanban", days_ago(1), days_ago(1)),
        ("s1", "subagent", days_ago(1), days_ago(1))])
    (home / "nisso_memory").mkdir()
    with contextlib.closing(sqlite3.connect(home / "nisso_memory/memory.db")) as c:
        c.executescript("CREATE TABLE memories (id INTEGER PRIMARY KEY, content TEXT);"
                        "INSERT INTO memories (content) VALUES ('one'), ('two');")
    dev = home / "profiles/dev"
    write(dev / "config.yaml", "{}\n")
    write(dev / "skills/x/SKILL.md", "no frontmatter\n")
    write(home / "profiles/.deleted/config.yaml", "{}\n")
    write(home / "profiles/stray/logs/x.log", "a folder that is no agent\n")
    return home


@pytest.fixture
def run(python: Path, tmp_path: Path):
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
def scan(run, home: Path, tmp_path: Path):
    return lambda: run("scan", "--kind", "hermes", "--source", home, "--work", tmp_path / "work")["agents"]


@pytest.fixture
def stage(run, home: Path, tmp_path: Path):
    def stage(*flags, agent: str = "default", name: str = "stage") -> tuple[Path, list[str]]:
        out = tmp_path / name
        return out, run("stage", "--kind", "hermes", "--source", home, "--agent", agent, "--out", out, *flags)["problems"]

    return stage


def load(path: Path):
    return json.loads(path.read_text())


# --- scan


def test_scan_lists_main_and_named_agents_not_hidden_ones(scan):
    agents = scan()
    assert [a["id"] for a in agents] == ["default", "dev"]
    assert [a["main"] for a in agents] == [True, False]
    assert (agents[0]["name"], agents[0]["description"], agents[0]["has_soul"]) == ("Anna", "Helps.", True)
    assert (agents[1]["name"], agents[1]["description"], agents[1]["has_soul"]) == ("dev", "", False)
    assert agents[0]["problems"] == agents[1]["problems"] == []


def test_scan_counts_the_rest(scan):
    main, dev = scan()
    assert main["memories"] == {"files": 3, "nisso": 2} and main["schedules"] == 1 and main["telegram"] is True
    assert dev["memories"] == {"files": 0, "nisso": 0} and dev["schedules"] == 0 and dev["telegram"] is False
    assert dev["sessions"] == {"people": 0, "automatic": 0, "people_90d": 0} and dev["sessions_error"] is None


def test_scan_counts_automatic_runs_apart(scan):
    assert AUTOMATIC == {"cron", "kanban", "subagent", "oneshot"}
    assert scan()[0]["sessions"] == {"people": 2, "automatic": 3, "people_90d": 1}


def test_scan_reads_a_schema_without_the_activity_column(scan, home):
    with contextlib.closing(sqlite3.connect(home / "state.db")) as c:
        c.execute("ALTER TABLE sessions DROP COLUMN last_activity_at")
    assert scan()[0]["sessions"] == {"people": 2, "automatic": 3, "people_90d": 1}


def continued(home: Path, *sessions) -> None:
    """Adds (id, parent, newest message in days ago, end_reason, model_config); a compression goes on in a child."""
    with contextlib.closing(sqlite3.connect(home / "state.db")) as c:
        c.execute("ALTER TABLE sessions ADD COLUMN end_reason TEXT")
        c.execute("ALTER TABLE sessions ADD COLUMN model_config TEXT")
        for sid, parent, age, reason, config in sessions:
            c.execute("INSERT INTO sessions VALUES (?, 'cli', ?, ?, NULL, ?, ?)", (sid, parent, days_ago(age), reason, config))
        c.commit()


def test_a_recent_conversation_counts_with_its_compressed_parts(scan, home):
    continued(home, ("a1", None, 300, "compression", None), ("a2", "a1", 200, "compression", None), ("a3", "a2", 5, None, None),
              ("b1", None, 300, "session_reset", None), ("b2", "b1", 5, None, None),
              ("c1-old", None, 300, "compression", None), ("c2", "c1-old", 5, None, '{"_branched_from": "c1-old"}'),
              ("d1", "d2", 5, "compression", None), ("d2", "d1", 5, "compression", None))
    # One was there; a1 to a3, b2, c2, and the two that name each other.
    assert scan()[0]["sessions"] == {"people": 11, "automatic": 3, "people_90d": 8}


def test_channels_other_than_telegram_are_named(scan, home):
    write(home / ".env", "TELEGRAM_BOT_TOKEN=s3cret\nDISCORD_BOT_TOKEN=s3cret\nMATRIX_PASSWORD=s3cret\nLINE_CHANNEL_SECRET=s3cret\n"
                         "WHATSAPP_ENABLED=false\nSLACK_BOT_TOKEN=\nMY_TOKEN=s3cret\n")
    write(home / "config.yaml", """
platforms: {slack: {enabled: true}, mattermost: {token: "${MY_TOKEN}"}, signal: {enabled: false}, sms: {token: "${NOT_SET}"},
  telegram: {enabled: true}, api_server: {enabled: true}, "s3cret value!": {enabled: true}}
gateway: {platforms: {irc-platform: {enabled: "yes"}}}
discord: {require_mention: true}
email: {require_mention: true}
""")
    main, dev = scan()
    assert main["channels"] == ["discord", "irc", "matrix", "mattermost", "slack"]
    assert dev["channels"] == []


def test_an_agent_deleted_in_the_engine_is_not_listed(scan, home):
    write(home / "profiles/.deleted/dev", "deleted\n")
    assert [a["id"] for a in scan()] == ["default"]


def test_bundled_unmodified_skill_is_marked_and_a_changed_one_is_not(scan):
    main, dev = scan()
    assert main["skills"] == [
        {"id": "dev/plan", "name": "plan", "bundled": False},
        {"id": "dev/review", "name": "code-review", "bundled": True},
        {"id": "own", "name": "own", "bundled": False},
    ]
    assert dev["skills"] == [{"id": "x", "name": "x", "bundled": False}]


def test_mcp_secret_is_flagged_but_never_printed(scan):
    # `run` looks for the secrets in everything that was printed.
    assert scan()[0]["mcp"] == [
        {"name": "time", "needs_keys": False, "uses_source_path": False},
        {"name": "github", "needs_keys": True, "uses_source_path": False},
        {"name": "notion", "needs_keys": True, "uses_source_path": False},
        {"name": "local", "needs_keys": False, "uses_source_path": True},
    ]


@pytest.mark.parametrize("file, text, code", [
    ("config.yaml", "a: [s3cret\n", "config"), ("config.yaml", "mcp_servers: {x: s3cret}\n", "config"),
    ("cron/jobs.json", '{"jobs": [s3cret', "cron"), ("profile.yaml", "- s3cret\n", "profile"),
    ("hindsight/config.json", "s3cret", "hindsight"), ("nisso_memory/memory.db", "s3cret" * 200, "nisso_memory"),
])
def test_a_damaged_part_is_a_problem_not_a_failure(scan, stage, home, file, text, code):
    write(home / file, text)
    main = scan()[0]
    assert main["problems"] == [code]
    assert len(main["skills"]) == 3 and main["sessions"]["people"] == 2
    out, problems = stage()
    assert problems == [code] and (out / "SOUL.md").exists()


def test_undecodable_text_is_a_problem_and_still_copied(scan, stage, home):
    (home / "memories/MEMORY.md").write_bytes(b"caf\xe9")
    main = scan()[0]
    assert main["problems"] == ["memories"] and main["memories"]["files"] == 1
    out, _ = stage()
    assert (out / "memories/MEMORY.md").read_bytes() == b"caf\xe9"


LOOP = "&l {command: npx, env: {A: s3cret}, again: *l}"


@pytest.mark.parametrize("config, servers", [
    (f"mcp_servers: {{loop: {LOOP}, good: {{command: npx}}}}", ["good"]),
    (f"mcp_servers: {{good: {{command: npx}}}}\nplatforms: {{slack: {{token: {LOOP}}}}}", ["good"]),
    (f"mcp_servers: {{good: {{command: npx}}}}\nplatforms: {{telegram: {{token: {'[' * 300}{']' * 300}}}}}", ["good"]),
])
def test_a_config_that_never_ends_damages_itself_only(scan, stage, home, config, servers):
    write(home / "config.yaml", config)
    main, dev = scan()
    assert [m["name"] for m in main["mcp"]] == servers
    assert main["telegram"] is True and main["sessions"]["people"] == 2 and len(main["skills"]) == 3
    assert dev["problems"] == []
    out, problems = stage()
    assert list(load(out / "config.json")["mcp_servers"]) == servers
    assert load(out / "telegram.json")["missing_keys"] == ["TELEGRAM_BOT_TOKEN"]
    if "*l" in config:
        assert main["problems"] == ["config"]
    if "loop" in config:
        assert problems == ["config"]


def test_a_job_that_is_nested_too_deep_hides_no_other(stage, home):
    deep = '{"id": "deep", "x": ' + "[" * 1500 + "]" * 1500 + "}"
    write(home / "cron/jobs.json", '{"jobs": [%s, {"id": "good"}]}' % deep)
    out, problems = stage()
    assert problems == ["cron"] and [j["id"] for j in load(out / "cron.json")["jobs"]] == ["good"]


@pytest.mark.parametrize("damage", [
    "UPDATE schema_version SET version = 's3cret'",
    "INSERT INTO sessions VALUES (NULL, 'cli', NULL, 5, NULL), ('x', 'cli', NULL, 5, NULL)",
])
def test_odd_values_in_a_database_damage_its_conversations_only(run, scan, home, tmp_path, damage):
    make_db(home / "profiles/dev/state.db", [("a", "cli", 1, 1)])
    with contextlib.closing(sqlite3.connect(home / "state.db")) as c:
        c.execute(damage)
        c.commit()
    main, dev = scan()
    assert main["sessions_error"] == "unreadable" and main["sessions"]["people"] == 0 and len(main["skills"]) == 3
    assert dev["sessions_error"] is None and dev["sessions"]["people"] == 1
    # Refused before the engine is needed, so this runs here too.
    assert run("sessions", "--kind", "hermes", "--source", home, "--agent", "default", "--work", tmp_path / "work",
               "--out", tmp_path / "out.jsonl", code=1) == {"error": "unreadable"}


def test_newer_schema_marks_conversations_only(scan, home):
    with contextlib.closing(sqlite3.connect(home / "state.db")) as c:
        c.execute("UPDATE schema_version SET version = 35")
        c.commit()
    main = scan()[0]
    assert main["sessions_error"] == "newer_schema" and main["sessions"]["people"] == 0
    assert len(main["skills"]) == 3 and main["problems"] == []


def test_damaged_database_marks_conversations_only(scan, home):
    write(home / "state.db", "s3cret" * 1000)
    main = scan()[0]
    assert main["sessions_error"] == "unreadable" and main["memories"]["files"] == 3


# --- stage


def test_texts_are_copied_byte_for_byte(stage, home):
    out, problems = stage()
    assert problems == []
    for file in ("SOUL.md", "memories/MEMORY.md", "memories/USER.md"):
        assert (out / file).read_bytes() == (home / file).read_bytes()


def test_entries_are_split_on_the_engine_delimiter_text_unchanged(stage):
    out, _ = stage()
    entries = [json.loads(line) for line in (out / "memories/entries.jsonl").read_text().split("\n")[:-1]]
    assert entries == [
        {"content": "First.", "file": "MEMORY.md"}, {"content": "Second § line\n\n  two ", "file": "MEMORY.md"},
        {"content": "Likes tea.", "file": "USER.md"},
    ]


def test_windows_line_ends_split_entries_too(stage, home):
    write(home / "memories/MEMORY.md", "a\r\nb\r\n§\r\nc d")
    out, _ = stage()
    lines = (out / "memories/entries.jsonl").read_text().splitlines()
    assert [json.loads(line)["content"] for line in lines[:2]] == ["a\r\nb", "c d"]


def test_stage_without_keys_holds_no_secret(stage):
    out, _ = stage()
    for p in out.rglob("*"):
        assert not p.is_file() or b"s3cret" not in p.read_bytes(), p
    config = load(out / "config.json")
    assert sorted(config) == ["description", "mcp_servers", "missing_keys", "name", "secret_places", "toolsets"]
    assert config["toolsets"] == ["web", "file"]
    assert config["mcp_servers"]["github"]["env"] == {"GITHUB_PERSONAL_ACCESS_TOKEN": None, "LOG": "info"}
    assert config["missing_keys"] == {"github": ["env.GITHUB_PERSONAL_ACCESS_TOKEN"], "notion": ["headers.Authorization"]}
    assert load(out / "telegram.json") == {
        "env": {"TELEGRAM_BOT_TOKEN": None, "TELEGRAM_ALLOWED_USERS": "42,43"}, "missing_keys": ["TELEGRAM_BOT_TOKEN"]}
    assert load(out / "hindsight.json") == {
        "api_url": "http://127.0.0.1:8888", "bank_id": "anna", "api_key": None, "missing_keys": ["api_key"]}
    cron = load(out / "cron.json")
    assert cron["jobs"][0]["prompt"] == "Use token: none" and cron["missing_keys"] == {"a1": ["monitor_url"]}


def test_stage_with_keys_fills_references_but_never_brings_provider_keys(stage):
    out, _ = stage("--with-keys")
    config = load(out / "config.json")
    assert config["missing_keys"] == {}
    assert config["secret_places"] == {"github": ["env.GITHUB_PERSONAL_ACCESS_TOKEN"], "notion": ["headers.Authorization"]}
    assert config["mcp_servers"]["github"]["env"]["GITHUB_PERSONAL_ACCESS_TOKEN"] == "s3cret"
    assert config["mcp_servers"]["notion"]["headers"]["Authorization"] == "Bearer notion-s3cret"
    assert load(out / "telegram.json")["env"]["TELEGRAM_BOT_TOKEN"] == "123456:tg-s3cret"
    everything = b"".join(p.read_bytes() for p in out.rglob("*") if p.is_file())
    assert b"sk-provider" not in everything and b"s3cret-model" not in everything


def test_scripts_of_jobs_come_along(stage, home, tmp_path):
    scripts = home / "scripts"
    write(scripts / "watch.sh", "#!/bin/sh\n").chmod(0o755)
    write(scripts / "sub/poll.py", "poll")
    write(scripts / "unused.sh", "unused")
    write(tmp_path / "outside.sh", "outside")
    (scripts / "alias.sh").symlink_to("watch.sh")
    (scripts / "escape.sh").symlink_to(tmp_path / "outside.sh")
    names = ["watch.sh", "sub/poll.py", str(scripts / "watch.sh"), "alias.sh", "gone.sh", "../../../outside.sh", "escape.sh", "sub", 7, None, ""]
    jobs = [{"id": f"j{i}", "name": f"Job {i}", "script": s} for i, s in enumerate(names)]
    write(home / "cron/jobs.json", json.dumps({"jobs": [*jobs, {"id": "m", "name": "Mon", "monitor_script": "sub/none.py"}]}))
    out, problems = stage()
    assert problems == []
    assert sorted(str(p.relative_to(out / "scripts")) for p in (out / "scripts").rglob("*") if p.is_file()) == [
        "alias.sh", "sub/poll.py", "watch.sh"]
    assert not (out / "scripts/alias.sh").is_symlink() and os.access(out / "scripts/watch.sh", os.X_OK)
    cron = load(out / "cron.json")
    assert [j["script"] for j in cron["jobs"][:4]] == ["watch.sh", "sub/poll.py", "watch.sh", "alias.sh"]
    assert cron["missing_scripts"] == [
        {"id": f"j{i}", "name": f"Job {i}", "script": names[i]} for i in range(4, 9)
    ] + [{"id": "m", "name": "Mon", "script": "sub/none.py"}]


def test_telegram_from_the_config_file(scan, stage, home):
    write(home / ".env", "")
    write(home / "config.yaml", "platforms: {telegram: {token: s3cret, allow_from: [7, 8], home_channel: {chat_id: 7, name: Me}}}")
    assert scan()[0]["telegram"] is True
    out, _ = stage()
    assert load(out / "telegram.json")["env"] == {
        "TELEGRAM_BOT_TOKEN": None, "TELEGRAM_ALLOWED_USERS": "7,8", "TELEGRAM_HOME_CHANNEL": "7",
        "TELEGRAM_HOME_CHANNEL_NAME": "Me"}


def test_a_named_agent_without_anything(stage, home):
    (home / "hindsight/config.json").unlink()
    out, problems = stage(agent="dev")
    assert problems == []
    assert load(out / "telegram.json") == {"env": {}, "missing_keys": []}
    assert load(out / "cron.json") == {"jobs": [], "missing_keys": {}, "missing_scripts": []}
    assert (out / "memories/entries.jsonl").read_text() == ""
    assert not any((out / n).exists() for n in ("SOUL.md", "nisso_memory.db", "hindsight.json", "memories/MEMORY.md"))


@pytest.mark.parametrize(("config", "banks"), [
    ({"bank_id": "a", "bankId": "b", "shared_bank_id": "team"}, {"bank_id": "a", "shared_bank_id": "team"}),
    ({"bankId": "b", "banks": {"hermes": {"bankId": "c"}}}, {"bank_id": "b"}),
    ({"banks": {"hermes": {"bankId": "c"}}}, {"bank_id": "c"}),
    ({"bank_id": "", "shared_bank_id": ""}, {"bank_id": "hermes"}),
    ({"bank_id": 7, "banks": [], "shared_bank_id": 7, "api_url": "http://127.0.0.1:8888/"}, {"bank_id": "hermes"}),
    ({"bank_id": "a", "shared_bank_id": "a"}, {"bank_id": "a"}),
])
def test_the_hindsight_banks_come_under_one_name(stage, home, config, banks):
    write(home / "hindsight/config.json", json.dumps({"api_url": "http://127.0.0.1:8888", **config}))
    out, problems = stage()
    assert problems == []
    assert load(out / "hindsight.json") == {"api_url": "http://127.0.0.1:8888", **banks, "missing_keys": []}


def test_the_old_memory_database_is_copied(stage):
    out, _ = stage()
    with contextlib.closing(sqlite3.connect(out / "nisso_memory.db")) as c:
        assert c.execute("SELECT content FROM memories").fetchall() == [("one",), ("two",)]


def test_skills_come_with_their_files_but_not_what_links_out(scan, run, home, tmp_path):
    own = home / "skills/own"
    write(own / "scripts/run.sh", "#!/bin/sh\n").chmod(0o755)
    write(own / ".env", "X=1\n")
    write(tmp_path / "private.txt", "not part of the skill")
    (own / "out").symlink_to(tmp_path / "private.txt")
    (own / "up").symlink_to(home)
    (own / "again").symlink_to(own)
    (own / "endless").symlink_to("endless")
    (own / "in").symlink_to(own / "scripts/run.sh")
    (own / "scripts/deep").symlink_to(tmp_path / "private.txt")
    os.mkfifo(own / "pipe")
    assert [s["id"] for s in scan()[0]["skills"]] == ["dev/plan", "dev/review", "own"]
    out = tmp_path / "stage"
    answer = run("stage", "--kind", "hermes", "--source", home, "--agent", "default", "--out", out)
    copy = out / "skills/own"
    assert answer == {"problems": [], "left_out": [
        {"skill": "own", "path": p} for p in ("endless", "out", "pipe", "scripts/deep", "up")], "not_brought": []}
    assert sorted(p.name for p in copy.iterdir()) == [".env", "SKILL.md", "again", "in", "scripts", "templates"]
    assert os.access(copy / "scripts/run.sh", os.X_OK)
    assert os.readlink(copy / "in") == "scripts/run.sh" and os.readlink(copy / "again") == "."
    assert (out / "skills/dev/plan/SKILL.md").exists() and not (out / "skills/dev/review").exists()


def test_a_skill_without_its_main_file_is_not_staged_but_named(run, home, tmp_path):
    write(tmp_path / "shared/SKILL.md", "---\nname: shared\n---\n")
    for name in ("alone", "group"):
        write(home / f"skills/{name}/notes.md", "notes")
        (home / f"skills/{name}/SKILL.md").symlink_to(tmp_path / "shared/SKILL.md")
    write(home / "skills/group/inner/SKILL.md", "---\nname: inner\n---\n")
    out = tmp_path / "stage"
    answer = run("stage", "--kind", "hermes", "--source", home, "--agent", "default", "--out", out)
    assert answer["left_out"] == [{"skill": "alone", "path": "SKILL.md"}, {"skill": "group", "path": "SKILL.md"}]
    assert not (out / "skills/alone").exists()
    assert [p.name for p in (out / "skills/group").iterdir()] == ["inner"] and (out / "skills/group/inner/SKILL.md").is_file()


def test_a_linked_skill_folder_is_a_skill_and_a_loop_of_folders_ends(scan, stage, home, tmp_path):
    write(tmp_path / "elsewhere/shared/SKILL.md", "---\nname: shared\n---\n")
    (home / "skills/linked").symlink_to(tmp_path / "elsewhere")
    (tmp_path / "elsewhere/loop").symlink_to(home / "skills")
    assert [s["id"] for s in scan()[0]["skills"]] == ["dev/plan", "dev/review", "linked/shared", "own"]
    out, _ = stage()
    assert (out / "skills/linked/shared/SKILL.md").is_file()


def test_an_unreadable_skill_hides_no_other(scan, stage, home):
    locked = write(home / "skills/locked/SKILL.md", "---\nname: locked\n---\n").parent
    locked.chmod(0)
    try:
        main = scan()[0]
        out, problems = stage()
    finally:
        locked.chmod(0o700)
    assert main["problems"] == problems == ["skills"] and len(main["skills"]) == 3
    assert (out / "skills/own/SKILL.md").exists()


def test_stage_files_are_for_the_owner_only(stage):
    out, _ = stage("--with-keys")
    assert all(p.lstat().st_mode & 0o077 == 0 for p in (out, *out.rglob("*")) if not p.is_symlink())


# --- secrets


@pytest.mark.parametrize("value", [
    ["--token=abc"], ["--api-key", "abc"], ["--header", "X-Api-Key: abc"], ["-H", "Authorization:Bearer abc"],
    ["-e", "GITHUB_TOKEN=abc"], ["sh", "-c", "export MY_SECRET=abc; run"], ['{"apiKey":"abc"}'], ["run --password abc"],
    ["ghp_abcdefghijklmnop1234"], ["https://x.example/mcp?api_key=abc"], ["https://x.example/mcp?sig=abc"],
    ["https://user:pass@x.example"], ["https://abc@x.example"], ["postgres://u:p@h/db"],
    ["https://x.example/s/Zm9vYmFyMTIzNDU2Nzg5MGFi/mcp"], ["https://[bad"],
    ["https://x.example/s/3f2504e0-4f89-41d3-9a0c-0305e82c3301/mcp"], {"url": "https://x.example/3F2504E0-4F89-41D3-9A0C-0305E82C3301"},
    {"env": {"PASSWORD": 1234}}, {"headers": {"Cookie": "abc"}}, {"tokens": {"a": "abc"}}, {"env": {"X": "Bearer abc"}},
    {"env": {"MYSQL_PASS": "abc"}}, {"env": {"DB_PWD": "abc"}}, {"env": {"GITHUB_PAT": "abc"}}, {"dbPwd": "abc"}, {"PASS2": "abc"},
    {"headers": {"X-Auth": "abc"}}, ["--pass", "abc"], ["--auth", "abc"], ["-e", "MYSQL_PASS=abc"], ["-H", "X-Auth:abc"],
    ["run --pwd abc"], ["run --token --abc"], ["--token", "--abc"], ["X=1 A=DB_PASS=abc"], [r'{\"db_pass\":\"abc\"}'],
    {"env": [{"name": "GITHUB_TOKEN", "value": "abc"}]}, {"env": [{"key": "GITHUB_TOKEN", "value": "abc"}]},
    {"env": [{"Name": "DB_PASS", "Value": 1234}]}, {"auth": {"type": "basic", "value": "abc"}}, {"DB_PASS": {"value": "abc"}},
    {"env": {"PGPASS": "abc"}}, {"env": {"MYSQLPWD": "abc"}}, {"env": {"GHPAT": "abc"}}, {"env": {"DB_PW": "abc"}},
    {"env": {"PASSCODE": "abc"}}, {"env": {"SIM_PIN": 1234}}, ["-e", "PGPASS=abc"], ["run --mysqlpwd abc"], ["--pin", "1234"],
    {"access_tokens": "1234"}, {"token": "1234"}, ["https://x.example/mcp?tokens=1234"], ["--tokens", "1234"],
])
def test_a_secret_is_found_wherever_it_stands(value):
    settled, missing = settle_secrets(value, {}, False)
    assert len(missing) == 1
    assert "abc" not in json.dumps(settled) and "1234" not in json.dumps(settled)
    assert settle_secrets(value, {}, True) == (value, [])


@pytest.mark.parametrize("value", [
    ["-y", "@modelcontextprotocol/server-filesystem", "/Users/anna/Documents"], ["mcp-server-time", "--port", "8080"],
    "https://mcp.example.com/mcp?region=eu", "https://mcp.example.com/v1/team-alpha/2026-12-13/sse",
    "https://mcp.example.com/api/v2/projects/1234567/mcp-server-time", "ssh://git@example.com/repo", {"sampling": {"max_tokens_cap": 4096}},
    {"API_KEY": ""}, {"API_KEY": None}, {"use_token": True}, "${workspaceFolder}/x", "${UNSET_HOST}",
    {"auth": "oauth"}, {"author": "Anna", "path": "/x", "ping": "yes", "passenger": "no"}, ["--no-auth", "serve"],
    {"maxTokens": 4096, "token_limit": "100"}, ["--max-tokens", "4096"], ["-e", "MAX_TOKENS=4096"],
    {"env": [{"name": "LOG", "value": "info"}, {"key": "LOG", "value": "info"}]},
])
def test_an_ordinary_value_stays(value):
    assert settle_secrets(value, {}, False) == (value, [])


@pytest.mark.parametrize("text", ["a" * 200_000, "token" * 40_000, "a-" * 100_000, "a=" * 100_000, "--a " * 50_000, "-eyJ" * 50_000])
def test_a_long_text_takes_no_time(text):
    start = time.process_time()
    is_secret_text(text)
    assert time.process_time() - start < 3


def test_a_reference_without_a_value_is_missing_also_with_keys():
    assert settle_secrets({"h": "Bearer ${MY_TOKEN}"}, {}, True) == ({"h": None}, ["h"])
    assert settle_secrets({"h": "${env:HOST}"}, {"HOST": "x"}, True) == ({"h": "x"}, [])
    assert settle_secrets({"h": "${env:HOST}"}, {"HOST": "x"}, False) == ({"h": None}, ["h"])


def test_env_file_forms():
    text = "# A=no\nA=1 # note\r\nexport B='x # y'\nC=\"q\\\"r\"\nD=${A}2\nE=\nF=a#b\n"
    assert parse_env(text) == {"A": "1", "B": "x # y", "C": 'q"r', "D": "12", "E": "", "F": "a#b"}


# --- databases and the source


def rows(db: Path) -> list[str]:
    with contextlib.closing(sqlite3.connect(db)) as c:
        return [r[0] for r in c.execute("SELECT id FROM sessions ORDER BY id")]


WRITER = """
import sqlite3, sys
c = sqlite3.connect(sys.argv[1], isolation_level=None)
c.execute("INSERT INTO sessions VALUES ('committed', 'cli', NULL, 1, NULL)")
c.execute("BEGIN IMMEDIATE")
c.execute("INSERT INTO sessions VALUES ('uncommitted', 'cli', NULL, 1, NULL)")
print("ready", flush=True)
sys.stdin.read()
"""


def test_a_live_writer_is_read_around_and_its_files_stay_as_they_are(scan, stage, home, tmp_path):
    with subprocess.Popen([sys.executable, "-c", WRITER, home / "state.db"], stdin=subprocess.PIPE, stdout=subprocess.PIPE) as writer:
        try:
            assert writer.stdout.readline() == b"ready\n"
            before = tree_hash(home)
            assert {"state.db-wal", "state.db-shm"} <= set(before)
            copy_database(home / "state.db", tmp_path / "state.db")
            assert scan()[0]["sessions"]["people"] == 3
            stage()
            assert tree_hash(home) == before
        finally:
            writer.stdin.close()
    assert rows(tmp_path / "state.db") == ["c1", "committed", "k1", "p-new", "p-old", "s1"]
    assert not list(tmp_path.glob("state.db-*"))


def add_session(db: Path, sid: str) -> None:
    with contextlib.closing(sqlite3.connect(db)) as c:
        c.execute("INSERT INTO sessions VALUES (?, 'cli', NULL, 1, NULL)", (sid,))
        c.commit()


@pytest.fixture
def writer_ends(home, monkeypatch):
    """A writer that goes away after the first look at its files: the -wal is gone when the read begins."""
    writer = sqlite3.connect(home / "state.db", isolation_level=None)
    writer.execute("INSERT INTO sessions VALUES ('first', 'cli', NULL, 1, NULL)")
    decide = import_shared._read_mode

    def install(after=lambda: None):
        def read_mode(src):
            monkeypatch.setattr(import_shared, "_read_mode", decide)
            writer.close()
            mode = decide(src)
            assert "immutable" in mode
            after()
            return mode

        monkeypatch.setattr(import_shared, "_read_mode", read_mode)

    yield install
    writer.close()


def test_a_write_during_a_lockless_read_is_noticed(home, tmp_path, writer_ends):
    writer_ends()
    reads = []

    def read(c):
        reads.append(c.execute("SELECT count(*) FROM sessions").fetchone()[0])
        if len(reads) == 1:
            add_session(home / "state.db", "second")
        return reads[-1]

    assert query_source(home / "state.db", tmp_path, read) == 7


def test_a_write_during_a_lockless_copy_is_noticed(home, tmp_path, writer_ends):
    writer_ends(lambda: late.execute("INSERT INTO sessions VALUES ('second', 'cli', NULL, 1, NULL)"))
    with contextlib.closing(sqlite3.connect(home / "state.db", isolation_level=None)) as late:
        copy_database(home / "state.db", tmp_path / "state.db")
    assert {"first", "second"} <= set(rows(tmp_path / "state.db"))


@pytest.fixture
def in_capitals(home) -> Path:
    other = home.parent.with_name("OLD") / "home"
    if not other.exists():
        pytest.skip("this disk tells capitals apart")
    return other


def test_the_source_in_other_capitals_is_still_the_source(run, home, in_capitals, tmp_path):
    before = tree_hash(home)
    source = ("--kind", "hermes", "--source", home)
    assert run("scan", *source, "--work", in_capitals / "work", code=1) == {"error": "bad_path"}
    assert run("stage", *source, "--agent", "dev", "--out", in_capitals / "a/b", code=1) == {"error": "bad_path"}
    with pytest.raises(Refused):
        copy_database(home / "state.db", in_capitals / "state.db")
    assert tree_hash(home) == before


@pytest.fixture
def after_a_crash(home):
    """The database as a killed process leaves it: committed rows only in the -wal."""
    def leave(*sidecars: str) -> None:
        with contextlib.closing(sqlite3.connect(home / "state.db", isolation_level=None)) as c:
            c.execute("INSERT INTO sessions VALUES ('in-wal', 'cli', NULL, 1, NULL)")
            kept = {s: (home / f"state.db{s}").read_bytes() for s in ("", *sidecars)}
        for suffix, data in kept.items():
            (home / f"state.db{suffix}").write_bytes(data)

    return leave


@pytest.mark.parametrize("sidecars", [("-wal",), ("-wal", "-shm")])
def test_rows_that_are_only_in_the_wal_are_read(scan, home, tmp_path, after_a_crash, sidecars):
    after_a_crash(*sidecars)
    before = tree_hash(home)
    assert scan()[0]["sessions"]["people"] == 3
    copy_database(home / "state.db", tmp_path / "state.db")
    assert "in-wal" in rows(tmp_path / "state.db")
    assert tree_hash(home) == before


def test_source_is_byte_identical_after_scan_and_stage(scan, stage, home):
    before = tree_hash(home)
    scan()
    stage()
    stage("--with-keys", agent="dev", name="stage-dev")
    assert tree_hash(home) == before


def test_a_database_without_wal_mode_is_read(scan, home):
    (home / "state.db").unlink()
    make_db(home / "state.db", [("a", "cli", 1, 1)], journal="DELETE")
    before = tree_hash(home)
    assert scan()[0]["sessions"]["people"] == 1
    assert tree_hash(home) == before


def test_a_read_only_source_can_be_read(scan, stage, home):
    folders = [home, *(p for p in home.rglob("*") if p.is_dir())]
    for p in folders:
        p.chmod(0o500)
    try:
        assert scan()[0]["sessions"]["people"] == 2
        assert stage()[1] == []
    finally:
        for p in folders:
            p.chmod(0o700)


def test_scan_leaves_nothing_in_the_work_folder(scan, tmp_path):
    scan()
    assert list((tmp_path / "work").iterdir()) == []


# --- the command line


def test_retired_lists_ids_deleted_in_the_target(run, tmp_path):
    db = tmp_path / "state.db"
    with contextlib.closing(sqlite3.connect(db)) as c:
        c.execute("CREATE TABLE state_meta (key TEXT PRIMARY KEY, value TEXT)")
        c.executemany("INSERT INTO state_meta VALUES (?, '{}')", [(RETIRED + "b",), (RETIRED + "a:1",), ("other",)])
        c.commit()
    work = tmp_path / "work"
    assert run("retired", "--db", db, "--work", work) == {"ids": ["a:1", "b"]}
    assert list(work.iterdir()) == []
    assert run("retired", "--db", tmp_path / "none.db", "--work", work) == {"ids": []}
    assert run("retired", "--db", db, code=1) == {"error": "usage"}


@pytest.mark.parametrize("statement", [None, "CREATE TABLE sessions (id TEXT)"])
def test_retired_is_empty_before_the_engine_made_its_tables(run, tmp_path, statement):
    db = tmp_path / "state.db"
    db.touch()
    if statement:
        with contextlib.closing(sqlite3.connect(db)) as c:
            c.execute(statement)
            c.commit()
    assert run("retired", "--db", db, "--work", tmp_path / "work") == {"ids": []}


def test_refusals_are_codes_only(run, home, tmp_path):
    source = ("--kind", "hermes", "--source", home)
    assert run("scan", "--kind", "s3cret", code=1) == {"error": "usage"}
    assert run("scan", "--kind", "hermes", "--source", tmp_path / "no", "--work", tmp_path / "w", code=1) == {"error": "no_source"}
    assert run("scan", *source, "--work", home / "work", code=1) == {"error": "bad_path"}
    assert run("stage", *source, "--agent", "../x", "--out", tmp_path / "o", code=1) == {"error": "no_agent"}
    write(tmp_path / "full/x", "")
    assert run("stage", *source, "--agent", "dev", "--out", tmp_path / "full", code=1) == {"error": "not_empty"}


def test_no_bytecode_is_written_next_to_the_scripts(scan):
    before = set(IMPORTER.rglob("*.pyc"))
    scan()
    assert set(IMPORTER.rglob("*.pyc")) == before


# --- a helper that outlives the app


def test_a_helper_ends_when_the_app_is_gone(python: Path, tmp_path: Path):
    old = tmp_path / "hangs"
    old.mkdir()
    os.mkfifo(old / "config.yaml")  # it waits for ever to open this
    start = ("import os, subprocess, sys, time\n"
             "p = subprocess.Popen([*sys.argv[1:], f'--parent={os.getpid()}'], start_new_session=True)\n"
             "print(p.pid, flush=True)\ntime.sleep(2)\nprint(p.poll(), flush=True)\ntime.sleep(60)")
    command = [python, "-I", "-B", IMPORTER / "nisso_import.py", "scan", "--kind", "hermes", "--source", old, "--work", tmp_path / "work"]
    with subprocess.Popen([sys.executable, "-c", start, *map(str, command)], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True) as app:
        pid = int(app.stdout.readline())
        try:
            assert app.stdout.readline() == "None\n"  # while the app is there it goes on
            app.kill()
            app.wait()
            for _ in range(50):
                time.sleep(0.1)
                try:
                    os.kill(pid, 0)
                except ProcessLookupError:
                    return
            pytest.fail("the helper is still there")
        finally:
            with contextlib.suppress(ProcessLookupError):
                os.kill(pid, 9)


def test_two_helpers_never_write_the_same_unfinished_file(run, tmp_path: Path):
    write(tmp_path / "bare/config.yaml", "{}\n")
    other = tmp_path / "out.jsonl.part"
    other.write_text("of a helper that was left behind")
    out = tmp_path / "out.jsonl"
    run("sessions", "--kind", "hermes", "--source", tmp_path / "bare", "--agent", "default", "--work", tmp_path / "work", "--out", out)
    assert out.read_text() == "" and other.read_text() == "of a helper that was left behind"
    assert sorted(p.name for p in tmp_path.glob("out*")) == ["out.jsonl", "out.jsonl.part"]


# --- a copy that fails half way


def cut_copies(monkeypatch, *names: str) -> None:
    real = import_shared.shutil.copyfile

    def copyfile(src, dst, **kwargs):
        if Path(src).name not in names:
            return real(src, dst, **kwargs)
        Path(dst).write_bytes(Path(src).read_bytes()[:3])
        raise OSError("Input/output error")

    monkeypatch.setattr(import_shared.shutil, "copyfile", copyfile)


def test_a_file_that_was_cut_short_does_not_stay_in_the_stage(tmp_path: Path, monkeypatch):
    for name in ("a/SKILL.md", "a/data/table.csv", "a/run.sh", "b/SKILL.md"):
        write(tmp_path / "skills" / name, "a long text\n")
    (tmp_path / "skills/a/link.csv").symlink_to("data/table.csv")
    problems = import_shared.Problems()
    skills = import_shared.find_skills(tmp_path / "skills", problems)
    cut_copies(monkeypatch, "table.csv")
    out = tmp_path / "stage"
    assert import_shared.stage_skills(skills, out, problems) == [{"skill": "a", "path": "data/table.csv"}]
    assert problems == ["skills"]
    assert sorted(p.relative_to(out).as_posix() for p in out.rglob("*") if p.is_file()) == ["a/SKILL.md", "a/run.sh", "b/SKILL.md"]
    # Without a whole SKILL.md it is no skill.
    cut_copies(monkeypatch, "SKILL.md")
    assert import_shared.stage_skills(skills, tmp_path / "again", problems) == [{"skill": s, "path": "SKILL.md"} for s in "ab"]
    assert list((tmp_path / "again").iterdir()) == []


def test_a_text_that_was_cut_short_does_not_stay_either(tmp_path: Path, monkeypatch):
    write(tmp_path / "SOUL.md", "a long text\n")
    real = Path.write_bytes

    def write_bytes(self, data):
        real(self, data[:3])
        raise OSError("No space left on device")

    monkeypatch.setattr(Path, "write_bytes", write_bytes)
    with pytest.raises(OSError):
        import_shared.copy_if_there(tmp_path / "SOUL.md", tmp_path / "copy.md")
    assert not (tmp_path / "copy.md").exists()
