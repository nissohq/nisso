"""scripts/engine/pack_helpers.py patch-web-extract: web_extract falls to the Nisso page reader instead of a search-only
backend, the page reader never becomes the search backend, and the keyless rescue never targets it.

The fixture is a small engine tree with the pinned engine's exact lines in tools/web_tools.py and
tools/web_tools_rescue.py, runnable with stubbed helpers.
"""

from __future__ import annotations

import subprocess
import sys
import types
from pathlib import Path

import pytest

ENGINE_SCRIPTS = Path(__file__).resolve().parents[2] / "scripts" / "engine"
HELPERS = ENGINE_SCRIPTS / "pack_helpers.py"
BUILD = ENGINE_SCRIPTS / "build-pack.sh"
ENGINE_TESTS = Path(__file__).resolve().parents[2] / "scripts" / "sharing" / "engine-tests.sh"
MARK = "# nisso (patch): page reader"

# The pinned engine's lines (a6d60eda), with stand-ins for the helpers they call.
WEB_TOOLS = '''
NOUS_MANAGED_PROVIDER = "nous"
STATE = {"config": {}, "selection": None, "providers": {}, "gateway": False, "autodetect": None, "loaded": 0}
_LEGACY_WEB_BACKENDS = frozenset({"firecrawl", "tavily", "exa", "ddgs"})


def read_selection(name):
    return STATE["selection"]


def _is_tool_gateway_ready():
    return STATE["gateway"]


def _configured_backend(key: str = "backend") -> str:
    return (STATE["config"].get(key) or "").lower().strip()


def _registered_web_provider(backend: str):
    return STATE["providers"].get(backend) if backend else None


def _list_registered_web_providers():
    return list(STATE["providers"].values())


def _probe(provider, method: str, context: str = ""):
    try:
        return bool(getattr(provider, method)())
    except Exception:
        return None


def _ensure_web_plugins_loaded() -> None:
    STATE["loaded"] += 1


def _keyless_backend():
    return None


def _get_backend() -> str:
    configured = _configured_backend()
    if configured:
        return "firecrawl" if configured == NOUS_MANAGED_PROVIDER else configured
    if read_selection("web") is not None:
        return "firecrawl"
    return _autodetect_backend() or _keyless_backend() or "firecrawl"


def _autodetect_backend():
    if STATE["autodetect"]:
        return STATE["autodetect"]

    # Plugin-contributed providers (built-ins are covered above); probe the held object directly.
    for provider in _list_registered_web_providers():
        if provider.name not in _LEGACY_WEB_BACKENDS and _probe(provider, "is_available"):
            return provider.name
    return None


def _get_extract_backend() -> str:
    """Backend for web_extract: ``web.extract_backend`` (strict, no probe) > ``web.backend`` > autodetect.
    A ``nous`` pin is managed Firecrawl; the client picks the gateway route for that capability."""
    pin = _configured_backend("extract_backend")
    return "firecrawl" if pin == NOUS_MANAGED_PROVIDER else pin or _get_backend()
'''

RESCUE = '''
ENABLED = {"on": True}


def _keyless_rescue_enabled():
    return ENABLED["on"]


def _rescue_eligible(provider) -> bool:
    """True when a failed call on *provider* should get a one-shot rescue."""
    if not _keyless_rescue_enabled() or provider is None:
        return False
    try:
        name = getattr(provider, "name", "")
        return name not in ("exa", "parallel")
    except Exception as exc:
        return False
'''

PLACES = {"tools/web_tools.py": WEB_TOOLS, "tools/web_tools_rescue.py": RESCUE}


class P:
    def __init__(self, name, *, search=True, extract=False, available=False):
        self.name, self._s, self._e, self._a = name, search, extract, available

    def supports_search(self):
        return self._s

    def supports_extract(self):
        return self._e

    def is_available(self):
        return self._a


def helpers():
    sys.path.insert(0, str(ENGINE_SCRIPTS))
    try:
        import pack_helpers
    finally:
        sys.path.pop(0)
    return pack_helpers


def engine_tree(root: Path, places: dict[str, str] = PLACES) -> Path:
    for rel, text in places.items():
        (root / rel).parent.mkdir(parents=True, exist_ok=True)
        (root / rel).write_text(text)
    return root


def snapshot(root: Path) -> dict[str, str]:
    return {str(p.relative_to(root)): p.read_text() for p in sorted(root.rglob("*")) if p.is_file()}


def load(root: Path, rel: str) -> dict:
    ns: dict = {}
    exec(compile((root / rel).read_text(), rel, "exec"), ns)
    return ns


def patched(tmp_path) -> dict:
    repo = engine_tree(tmp_path)
    helpers().patch_web_extract(repo)
    return load(repo, "tools/web_tools.py")


NISSO = P("nisso", search=False, extract=True, available=True)


def with_providers(ns, *providers):
    ns["STATE"]["providers"] = {p.name: p for p in (*providers, NISSO)}
    return ns


def test_applies_all_three(tmp_path):
    repo = engine_tree(tmp_path)
    assert helpers().patch_web_extract(repo) == 3
    assert (repo / "tools/web_tools.py").read_text().count(MARK) == 2
    assert (repo / "tools/web_tools_rescue.py").read_text().count(MARK) == 1


def test_is_idempotent(tmp_path):
    repo = engine_tree(tmp_path)
    helpers().patch_web_extract(repo)
    before = snapshot(repo)
    assert helpers().patch_web_extract(repo) == 0
    assert snapshot(repo) == before


@pytest.mark.parametrize("rel", sorted(PLACES))
def test_refuses_a_changed_anchor_and_writes_nothing(tmp_path, rel):
    repo = engine_tree(tmp_path)
    (repo / rel).write_text(PLACES[rel].replace("    if ", "    if  "))
    before = snapshot(repo)
    with pytest.raises(SystemExit, match="patch anchor found 0 times"):
        helpers().patch_web_extract(repo)
    assert snapshot(repo) == before


def test_refuses_a_twice_found_anchor_and_writes_nothing(tmp_path):
    repo = engine_tree(tmp_path, {**PLACES, "tools/web_tools_rescue.py": RESCUE + RESCUE})
    before = snapshot(repo)
    with pytest.raises(SystemExit, match="patch anchor found 2 times"):
        helpers().patch_web_extract(repo)
    assert snapshot(repo) == before


def test_patched_files_compile(tmp_path):
    repo = engine_tree(tmp_path)
    helpers().patch_web_extract(repo)
    for rel in PLACES:
        compile((repo / rel).read_text(), rel, "exec")


def test_refuses_a_patch_that_does_not_compile(tmp_path, monkeypatch):
    h = helpers()
    name, old, new = h.WEB_EXTRACT_PATCHES[0]
    monkeypatch.setattr(h, "WEB_EXTRACT_PATCHES", ((name, old, new + "    )\n"), *h.WEB_EXTRACT_PATCHES[1:]))
    repo = engine_tree(tmp_path)
    before = snapshot(repo)
    with pytest.raises(SyntaxError):
        h.patch_web_extract(repo)
    assert snapshot(repo) == before


# What the patched code decides (spec "Resolution order").
def test_no_keys_reads_with_nisso(tmp_path):
    ns = with_providers(patched(tmp_path), P("exa", extract=True))
    assert ns["_get_extract_backend"]() == "nisso"
    assert ns["STATE"]["loaded"] >= 1  # the registry is filled before it is asked


def test_a_search_only_shared_backend_falls_to_nisso(tmp_path):
    ns = with_providers(patched(tmp_path), P("ddgs", available=True))
    ns["STATE"]["config"] = {"backend": "ddgs"}
    assert ns["_get_extract_backend"]() == "nisso"


def test_an_extract_pin_is_kept(tmp_path):
    ns = with_providers(patched(tmp_path), P("tavily", extract=True))
    ns["STATE"]["config"] = {"extract_backend": "tavily", "backend": "ddgs"}
    assert ns["_get_extract_backend"]() == "tavily"
    ns["STATE"]["config"] = {"extract_backend": "nous"}
    assert ns["_get_extract_backend"]() == "firecrawl"
    ns["STATE"]["config"] = {"extract_backend": "typo"}
    assert ns["_get_extract_backend"]() == "typo"


def test_a_configured_extract_capable_backend_is_kept_without_a_key(tmp_path):
    ns = with_providers(patched(tmp_path), P("tavily", extract=True))
    ns["STATE"]["config"] = {"backend": "tavily"}
    assert ns["_get_extract_backend"]() == "tavily"


def test_a_configured_unknown_backend_keeps_its_error(tmp_path):
    ns = with_providers(patched(tmp_path))
    ns["STATE"]["config"] = {"backend": "typo"}
    assert ns["_get_extract_backend"]() == "typo"


def test_a_keyed_autodetected_backend_is_kept(tmp_path):
    ns = with_providers(patched(tmp_path), P("firecrawl", extract=True, available=True))
    ns["STATE"]["autodetect"] = "firecrawl"
    assert ns["_get_extract_backend"]() == "firecrawl"


def test_the_managed_gateway_is_kept(tmp_path):
    ns = with_providers(patched(tmp_path), P("firecrawl", extract=True))
    ns["STATE"]["autodetect"], ns["STATE"]["gateway"] = "firecrawl", True
    assert ns["_get_extract_backend"]() == "firecrawl"
    ns["STATE"]["gateway"], ns["STATE"]["selection"] = False, "nous"
    ns["STATE"]["autodetect"] = None
    assert ns["_get_extract_backend"]() == "firecrawl"


@pytest.fixture
def legacy_order(monkeypatch):
    """The registry's legacy preference, as the patched code imports it."""
    agent = types.ModuleType("agent")
    registry = types.ModuleType("agent.web_search_registry")
    registry._LEGACY_PREFERENCE = ("firecrawl", "parallel", "tavily", "perplexity", "exa", "searxng", "brave-free", "ddgs")
    agent.web_search_registry = registry
    monkeypatch.setitem(sys.modules, "agent", agent)
    monkeypatch.setitem(sys.modules, "agent.web_search_registry", registry)


def test_a_search_only_shared_backend_with_a_keyed_extractor_uses_the_keyed_one(tmp_path, legacy_order):
    ns = with_providers(patched(tmp_path), P("ddgs", available=True), P("tavily", extract=True, available=True),
                        P("firecrawl", extract=True, available=True), P("exa", extract=True))
    ns["STATE"]["config"] = {"backend": "ddgs"}
    assert ns["_get_extract_backend"]() == "firecrawl"  # the legacy preference, not registration order
    ns["STATE"]["providers"]["firecrawl"]._a = False
    assert ns["_get_extract_backend"]() == "tavily"


def test_an_own_keyed_extract_only_plugin_is_kept(tmp_path, legacy_order):
    ns = with_providers(patched(tmp_path), P("mine", search=False, extract=True, available=True))
    assert ns["_get_extract_backend"]() == "mine"
    ns["STATE"]["providers"]["mine"]._a = False
    assert ns["_get_extract_backend"]() == "nisso"


def test_a_keyed_extractor_without_the_registry_order_is_still_found(tmp_path):
    ns = with_providers(patched(tmp_path), P("ddgs", available=True), P("tavily", extract=True, available=True))
    ns["STATE"]["config"] = {"backend": "ddgs"}
    assert ns["_get_extract_backend"]() == "tavily"


def test_search_autodetect_skips_the_page_reader(tmp_path):
    ns = with_providers(patched(tmp_path))
    assert ns["_autodetect_backend"]() is None
    ns["STATE"]["providers"]["custom"] = P("custom", available=True)
    assert ns["_autodetect_backend"]() == "custom"


def test_no_rescue_for_the_page_reader(tmp_path):
    repo = engine_tree(tmp_path)
    helpers().patch_web_extract(repo)
    ns = load(repo, "tools/web_tools_rescue.py")
    assert ns["_rescue_eligible"](NISSO) is False
    assert ns["_rescue_eligible"](P("tavily")) is True


def test_cli_step(tmp_path):
    repo = engine_tree(tmp_path)
    r = subprocess.run([sys.executable, "-I", str(HELPERS), "patch-web-extract", repo], capture_output=True, text=True,
                       timeout=60)
    assert r.returncode == 0, r.stderr
    assert "page reader patches applied: 3" in r.stdout


def test_build_and_engine_tests_bundle_and_patch():
    build = BUILD.read_text()
    assert 'pack_helpers.py" patch-web-extract "$repo"' in build
    assert build.index("patch-no-channels") < build.index('patch-web-extract "$repo"')
    assert 'bundle_nisso_fetch "$repo"' in build
    assert build.index('bundle_nisso_projects "$repo"') < build.index('bundle_nisso_fetch "$repo"')
    # Its self-test needs the venv's httpx and lxml, so it runs once the dependencies are in.
    assert build.index('--no-dev --python') < build.index('selftest_nisso_fetch "$repo" "$payload/venv/bin/python3"')
    assert "plugins/web/nisso_fetch" in build
    tests = ENGINE_TESTS.read_text()
    assert 'plugins/web/nisso_fetch"' in tests and "patch-web-extract" in tests
