"""What the app asks the running engine before a share may be used: does it guard this share, and which toolsets does
it offer there. Run by scripts/sharing/engine-tests.sh."""

from __future__ import annotations

import asyncio
import json
import os
import uuid
from pathlib import Path

import pytest

if os.environ.get("NISSO_ENGINE_TESTS") != "1":
    pytest.exit("run these with scripts/sharing/engine-tests.sh: they must not see the real ~/.hermes", 2)

from agent.runtime_scope import bind_profile_scope
from agent.terminal_env_registry import get_provider
from hermes_cli.plugins import discover_plugins, get_plugin_manager
from hermes_cli.web_routers.tools import get_terminal_backends, get_toolsets

ROOT = Path(os.environ["HERMES_HOME"])
# As the app writes it (app/src/main/sharing/profile-files.ts).
SETTINGS = {
    "agent": {
        "coding_context": "off", "environment_probe": False, "verify_on_stop": False, "bot_mode_protocol": False,
        "disabled_toolsets": ["project", "desktop_ui", "catalog"],
    },
    "approvals": {"mode": "manual"},
    "memory": {"memory_enabled": False, "user_profile_enabled": False},
    "tools": {"tool_search": {"enabled": "off"}, "connectors": {"enabled": False}},
    "stt": {"enabled": False},
}


def make_share(tmp_path: Path, toolsets=("clarify", "skills", "memory"), **config) -> Path:
    share_id = uuid.uuid4().hex[:16]
    home = ROOT / "profiles" / f"share-{share_id}"
    home.mkdir(parents=True)
    settings = SETTINGS | {
        "terminal": {"backend": "nisso_jail", "cwd": str(home / "engine-cwd")},
        "platform_toolsets": {"cli": list(toolsets)},
    } | config
    (home / "config.yaml").write_text(json.dumps(settings), encoding="utf-8")  # JSON is YAML
    (home / "nisso-share.json").write_text(json.dumps({
        "version": 1, "shareId": share_id, "guestName": "Anna", "tools": ["clarify"], "mcpServers": [],
        "memory": {"mode": "own", "home": None, "agentId": None}}), encoding="utf-8")
    return home


def jail_row(profile: str) -> dict:
    answer = asyncio.run(get_terminal_backends(profile=profile))
    rows = [r for r in answer["backends"] if r["name"] == "nisso_jail"]
    assert len(rows) == 1
    return rows[0]


def marked(home: Path) -> dict:
    return json.loads((home / "nisso-jail.loaded").read_text())


MINE = {"pid": os.getpid(), "version": 1}


def test_the_running_engine_says_that_it_guards_a_share(tmp_path):
    home = make_share(tmp_path)
    row = jail_row(home.name)  # the first call ever for this profile
    assert (row["active"], row["status"], row["detail"]) == (True, "ready", f"guarding pid={os.getpid()}")
    assert marked(home) == MINE
    # Another engine process has loaded the plugins there since.
    (home / "nisso-jail.loaded").write_text(json.dumps({"pid": os.getppid(), "version": 1}))
    assert jail_row(home.name)["detail"] == f"guarding pid={os.getpid()}"
    assert marked(home) == MINE


@pytest.mark.parametrize("policy", [True, False])
def test_with_and_without_a_folder(tmp_path, policy):
    home = make_share(tmp_path)
    if policy:
        (tmp_path / "folder").mkdir()
        (home / "nisso-jail.json").write_text(json.dumps(
            {"shareId": home.name.removeprefix("share-"), "folder": str(tmp_path / "folder"), "write": True}))
    assert jail_row(home.name)["status"] == "ready"


def test_a_share_without_the_hook_is_not_guarded(tmp_path):
    home = make_share(tmp_path)
    jail_row(home.name)
    (home / "nisso-jail.loaded").unlink()
    with bind_profile_scope(home):
        hooks = get_plugin_manager()._hooks["pre_tool_call"]
        ours = [h for h in hooks if h.__name__ == "keep_jailed"]
        assert len(ours) == 1
        hooks.remove(ours[0])
    row = jail_row(home.name)
    assert row["status"] == "unavailable" and "pid" not in row["detail"]
    assert not (home / "nisso-jail.loaded").exists()


@pytest.mark.parametrize("broken", ["{", None])
def test_a_share_with_broken_rules_is_not_guarded(tmp_path, broken):
    home = make_share(tmp_path)
    (home / "nisso-share.json").unlink()
    if broken:
        (home / "nisso-share.json").write_text(broken)
    assert jail_row(home.name)["status"] == "unavailable"


def test_an_owners_bot_gets_the_usual_answer(tmp_path):
    home = ROOT / "profiles" / f"anna-{uuid.uuid4().hex[:8]}"
    home.mkdir(parents=True)
    (home / "config.yaml").write_text("{}")
    row = jail_row(home.name)
    assert (row["active"], row["status"], row["detail"]) == (False, "ready", "")
    assert not (home / "nisso-jail.loaded").exists()
    with bind_profile_scope(home):
        discover_plugins()
        assert get_provider("nisso_jail").probe() == ("ready", "")


@pytest.mark.parametrize("toolsets", [
    ["clarify", "skills", "memory"],
    ["clarify", "skills", "memory", "file", "terminal", "search"],
    ["clarify", "skills", "memory", "file"],
])
def test_the_engine_offers_no_other_toolset(tmp_path, toolsets):
    home = make_share(tmp_path, [*toolsets, "crm"], mcp_servers={"crm": {"command": "true"}})
    rows = asyncio.run(get_toolsets(profile=home.name))
    on = {(r["name"], r["platform"]) for r in rows if r["enabled"]}
    assert {name for name, platform in on if platform == "cli"} == set(toolsets) - {"search"}


def test_a_toolset_too_many_shows(tmp_path):
    home = make_share(tmp_path, ["clarify", "skills", "memory", "browser"])
    rows = asyncio.run(get_toolsets(profile=home.name))
    assert "browser" in {r["name"] for r in rows if r["enabled"]}


def test_the_questions_leave_the_config_as_the_app_wrote_it(tmp_path):
    home = make_share(tmp_path)
    before = (home / "config.yaml").read_bytes()
    jail_row(home.name)
    asyncio.run(get_toolsets(profile=home.name))
    assert (home / "config.yaml").read_bytes() == before
