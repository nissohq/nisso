"""scripts/engine/pack_helpers.py patch-no-channels: the core pack ships no messaging channels.

The fixture is a small engine tree with the same layout as the pinned engine: every bundled platform under
plugins/platforms/, the gateway's own adapters under gateway/platforms/ and the route the app reads.
"""

from __future__ import annotations

import asyncio
import subprocess
import sys
from pathlib import Path

import pytest

ENGINE_SCRIPTS = Path(__file__).resolve().parents[2] / "scripts" / "engine"
HELPERS = ENGINE_SCRIPTS / "pack_helpers.py"
BUILD = ENGINE_SCRIPTS / "build-pack.sh"

CHANNELS = ("telegram", "discord", "slack", "whatsapp", "whatsapp_cloud", "signal", "matrix", "mattermost", "email",
            "sms", "teams", "google_chat", "irc", "line", "bluebubbles", "simplex", "photon")
# Read in the pinned engine: these three message people too (see the task report).
ALSO_CHANNELS = ("buzz", "raft", "ntfy")
KEPT_PLUGINS = ("a2a",)
KEPT_GATEWAY = ("api_server.py", "api_server_runs.py", "api_server_cron_jobs.py", "webhook.py", "webhook_ingress.py",
                "webhook_delivery.py", "base.py", "base_chunking.py", "_shared.py", "msgraph_webhook.py", "event.py",
                "__init__.py")

ROUTE = (
    "from typing import Optional\n\n\n"
    "class _Router:\n"
    "    def get(self, path):\n"
    "        def deco(fn):\n"
    "            ROUTES[path] = fn\n"
    "            return fn\n"
    "        return deco\n\n\n"
    "ROUTES = {}\nrouter = _Router()\n\n\n"
    "@router.get(\"/api/messaging/platforms\")\n"
    "async def get_messaging_platforms(profile: Optional[str] = None):\n"
    "    return {\"platforms\": [{\"id\": \"telegram\"}], \"available\": []}\n"
)


# The catalog and plugin-install places, as small runnable stand-ins with the pinned engine's exact lines.
CATALOG_LISTING = (
    "from __future__ import annotations\n"
    "from typing import Any, Collection, Optional\n\n\n"
    "class CatalogPlatform:\n    pass\n\n\n"
    "def available_catalog_platforms(provided: Optional[Collection[str]] = None) -> list[CatalogPlatform]:\n"
    "    return [\"qqbot\"]\n\n\n"
    "def install_catalog_platform(name: str) -> dict[str, Any]:\n"
    "    return {\"ok\": True, \"plugin_name\": name}\n"
)
CATALOG_PENDING = (
    "from pathlib import Path\n\n\n"
    "def pending_entries(home: Path, *, _catalog: list | None = None) -> list:\n"
    "    return [\"weixin\"]\n"
)
PLUGIN_INSTALL = (
    "class PluginOperationError(Exception):\n"
    "    def __init__(self, *args, failure_class=None):\n"
    "        super().__init__(*args)\n        self.failure_class = failure_class\n\n\n"
    "class _PC:\n    PluginOperationError = PluginOperationError\n\n\n"
    "def _pc():\n    return _PC\n\n\n"
    "def _install_plugin_core(manifest, allow_removed=False):\n"
    "    if True:\n"
    "        if not allow_removed:  # every install surface lands here, before any dependency is resolved\n"
    "            pass\n"
    "        return \"installed\"\n"
)
# The relay connector carries other messaging platforms (GATEWAY_RELAY_URL / gateway.relay_url): never on in the pack.
RELAY = (
    "import os\nfrom typing import Optional\n\nREGISTERED = []\n\n\n"
    "def relay_url() -> Optional[str]:\n"
    "    return os.environ.get(\"GATEWAY_RELAY_URL\", \"\").strip() or None\n\n\n"
    "def register_relay_adapter(force: bool = False, url: Optional[str] = None) -> bool:\n"
    "    resolved = url if url is not None else relay_url()\n"
    "    if not (force or resolved):\n        return False\n"
    "    REGISTERED.append(resolved)\n    return True\n"
)
RELAY_ENROLL = (
    "import sys\n\nPOSTED = []\n\n\n"
    "def cmd_gateway_enroll(args) -> None:\n"
    "    POSTED.append(args)\n"
)
PLACES = {"hermes_cli/catalog_platform_listing.py": CATALOG_LISTING, "hermes_cli/catalog_platforms.py": CATALOG_PENDING,
          "hermes_cli/plugins_cmd_install.py": PLUGIN_INSTALL, "gateway/relay/__init__.py": RELAY,
          "hermes_cli/gateway_enroll.py": RELAY_ENROLL}
REFUSAL = "Messaging channels are not part of this app."


def helpers():
    sys.path.insert(0, str(ENGINE_SCRIPTS))
    try:
        import pack_helpers
    finally:
        sys.path.pop(0)
    return pack_helpers


def engine_tree(root: Path, route: str = ROUTE) -> Path:
    for name in CHANNELS + ALSO_CHANNELS + KEPT_PLUGINS:
        d = root / "plugins" / "platforms" / name
        d.mkdir(parents=True)
        (d / "__init__.py").write_text("")
        (d / "plugin.yaml").write_text(f"name: {name}-platform\nkind: platform\n")
    (root / "plugins" / "platforms" / "ADDING_A_PLATFORM.md").write_text("docs\n")
    gw = root / "gateway" / "platforms"
    gw.mkdir(parents=True)
    for f in KEPT_GATEWAY + ("whatsapp_common.py",):
        (gw / f).write_text("x = 1\n")
    web = root / "hermes_cli" / "web_routers"
    web.mkdir(parents=True)
    (web / "messaging.py").write_text(route)
    for rel, text in PLACES.items():
        (root / rel).parent.mkdir(parents=True, exist_ok=True)
        (root / rel).write_text(text)
    return root


def load(root: Path, rel: str) -> dict:
    ns: dict = {}
    exec(compile((root / rel).read_text(), rel, "exec"), ns)
    return ns


def snapshot(root: Path) -> dict[str, str]:
    return {str(p.relative_to(root)): p.read_text() for p in sorted(root.rglob("*")) if p.is_file()}


def run_cli(*args: object) -> subprocess.CompletedProcess:
    return subprocess.run([sys.executable, "-I", str(HELPERS), *map(str, args)], capture_output=True, text=True, timeout=60)


def test_removes_every_messaging_adapter(tmp_path):
    repo = engine_tree(tmp_path)
    removed = helpers().patch_no_channels(repo)
    for name in CHANNELS + ALSO_CHANNELS:
        assert not (repo / "plugins" / "platforms" / name).exists(), name
        assert f"plugins/platforms/{name}" in removed
    assert not (repo / "gateway" / "platforms" / "whatsapp_common.py").exists()
    assert "gateway/platforms/whatsapp_common.py" in removed


def test_keeps_the_api_the_webhooks_and_what_they_import(tmp_path):
    repo = engine_tree(tmp_path)
    helpers().patch_no_channels(repo)
    for f in KEPT_GATEWAY:
        assert (repo / "gateway" / "platforms" / f).is_file(), f
    for name in KEPT_PLUGINS:
        assert (repo / "plugins" / "platforms" / name / "__init__.py").is_file(), name
    assert sorted(p.name for p in (repo / "plugins" / "platforms").iterdir() if p.is_dir()) == list(KEPT_PLUGINS)


def test_messaging_platforms_route_answers_an_empty_list(tmp_path):
    repo = engine_tree(tmp_path)
    helpers().patch_no_channels(repo)
    text = (repo / "hermes_cli" / "web_routers" / "messaging.py").read_text()
    ns: dict = {}
    exec(compile(text, "messaging.py", "exec"), ns)
    assert asyncio.run(ns["ROUTES"]["/api/messaging/platforms"]()) == []
    assert asyncio.run(ns["ROUTES"]["/api/messaging/platforms"](profile="bot")) == []


def test_is_idempotent(tmp_path):
    repo = engine_tree(tmp_path)
    assert helpers().patch_no_channels(repo)
    before = snapshot(repo)
    assert helpers().patch_no_channels(repo) == []
    assert snapshot(repo) == before


def test_refuses_an_engine_whose_route_changed_and_writes_nothing(tmp_path):
    repo = engine_tree(tmp_path, route=ROUTE.replace("async def get_messaging_platforms", "async def list_platforms"))
    before = snapshot(repo)
    with pytest.raises(SystemExit, match="patch anchor found 0 times"):
        helpers().patch_no_channels(repo)
    assert snapshot(repo) == before


def test_refuses_an_engine_without_an_expected_adapter(tmp_path):
    repo = engine_tree(tmp_path)
    (repo / "plugins" / "platforms" / "telegram" / "__init__.py").unlink()
    (repo / "plugins" / "platforms" / "telegram" / "plugin.yaml").unlink()
    (repo / "plugins" / "platforms" / "telegram").rmdir()
    before = snapshot(repo)
    with pytest.raises(SystemExit, match="plugins/platforms/telegram"):
        helpers().patch_no_channels(repo)
    assert snapshot(repo) == before


def test_refuses_an_engine_with_a_platform_nobody_classified(tmp_path):
    repo = engine_tree(tmp_path)
    (repo / "plugins" / "platforms" / "pigeon").mkdir()
    (repo / "plugins" / "platforms" / "pigeon" / "__init__.py").write_text("")
    before = snapshot(repo)
    with pytest.raises(SystemExit, match="pigeon"):
        helpers().patch_no_channels(repo)
    assert snapshot(repo) == before


def test_refuses_an_engine_without_the_api_server(tmp_path):
    repo = engine_tree(tmp_path)
    (repo / "gateway" / "platforms" / "api_server.py").unlink()
    with pytest.raises(SystemExit, match="api_server.py"):
        helpers().patch_no_channels(repo)
    assert (repo / "plugins" / "platforms" / "telegram").is_dir()


def test_cli_step(tmp_path):
    repo = engine_tree(tmp_path)
    r = run_cli("patch-no-channels", repo)
    assert r.returncode == 0, r.stderr
    assert "messaging channels removed: 21" in r.stdout
    assert not (repo / "plugins" / "platforms" / "telegram").exists()


def test_build_leaves_out_the_messaging_extras_and_the_whatsapp_bridge():
    text = BUILD.read_text()
    line = next(x for x in text.splitlines() if x.startswith("CORE_EXCLUDED_EXTRAS="))
    for extra in ("messaging", "slack", "matrix", "matrix-e2ee", "telegram", "discord", "google-chat", "sms", "teams",
                  "feishu", "termux", "termux-all"):  # termux: the Android bundles pull python-telegram-bot
        assert f" {extra} " in line.replace('"', " ").replace("}", " "), extra
    assert "scripts/whatsapp-bridge" not in "\n".join(x for x in text.splitlines() if not x.lstrip().startswith("#"))
    assert 'pack_helpers.py" patch-no-channels "$repo"' in text


def test_the_catalog_offers_no_platform(tmp_path):
    repo = engine_tree(tmp_path)
    helpers().patch_no_channels(repo)
    ns = load(repo, "hermes_cli/catalog_platform_listing.py")
    assert ns["available_catalog_platforms"]() == []
    assert ns["install_catalog_platform"]("qqbot") == {"ok": False, "error": REFUSAL, "install_command": ""}


def test_a_gateway_start_installs_no_catalog_platform(tmp_path):
    repo = engine_tree(tmp_path)
    helpers().patch_no_channels(repo)
    assert load(repo, "hermes_cli/catalog_platforms.py")["pending_entries"](tmp_path) == []


def test_no_plugin_install_takes_a_platform_plugin(tmp_path):
    repo = engine_tree(tmp_path)
    helpers().patch_no_channels(repo)
    ns = load(repo, "hermes_cli/plugins_cmd_install.py")
    with pytest.raises(ns["PluginOperationError"], match=REFUSAL):
        ns["_install_plugin_core"]({"name": "qqbot", "kind": "platform"})
    with pytest.raises(ns["PluginOperationError"], match=REFUSAL):
        ns["_install_plugin_core"]({"name": "x", "kind": " Platform "}, allow_removed=True)
    assert ns["_install_plugin_core"]({"name": "tools", "kind": "standalone"}) == "installed"
    assert ns["_install_plugin_core"]({"name": "tools"}) == "installed"


@pytest.mark.parametrize("rel", sorted(PLACES))
def test_refuses_an_engine_whose_patched_code_changed(tmp_path, rel):
    repo = engine_tree(tmp_path)
    (repo / rel).write_text("pass\n")
    before = snapshot(repo)
    with pytest.raises(SystemExit, match="patch anchor found 0 times"):
        helpers().patch_no_channels(repo)
    assert snapshot(repo) == before


def test_the_relay_never_connects(tmp_path, monkeypatch):
    repo = engine_tree(tmp_path)
    helpers().patch_no_channels(repo)
    monkeypatch.setenv("GATEWAY_RELAY_URL", "wss://connector.example.com/relay")
    monkeypatch.setenv("GATEWAY_RELAY_PLATFORMS", "telegram,discord")
    ns = load(repo, "gateway/relay/__init__.py")
    assert ns["relay_url"]() is None
    assert ns["register_relay_adapter"]() is False
    assert ns["register_relay_adapter"](force=True, url="wss://connector.example.com/relay") is False
    assert ns["REGISTERED"] == []


def test_the_relay_cannot_be_enrolled(tmp_path, capsys):
    repo = engine_tree(tmp_path)
    helpers().patch_no_channels(repo)
    ns = load(repo, "hermes_cli/gateway_enroll.py")
    with pytest.raises(SystemExit) as e:
        ns["cmd_gateway_enroll"](object())
    assert e.value.code == 1 and REFUSAL in capsys.readouterr().out
    assert ns["POSTED"] == []
