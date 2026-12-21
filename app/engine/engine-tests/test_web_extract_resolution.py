"""Which backend web_extract uses, inside the real, pinned engine with the page reader bundled and patched in
(spec "Resolution order"): with no key it reads with the Nisso page reader; keyed and explicitly configured setups
behave as before. Run by scripts/sharing/engine-tests.sh: no key of whoever runs it reaches these tests."""

from __future__ import annotations

import ast
import asyncio
import sys
import json
import os
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest

if os.environ.get("NISSO_ENGINE_TESTS") != "1":
    pytest.exit("run these with scripts/sharing/engine-tests.sh: they must not see the real ~/.hermes", 2)

import tools.web_tools as wt
import utils.url_safety as url_safety
from agent import secret_scope
import agent.web_search_registry as registry
from agent.web_search_registry import get_provider
from plugins.web._common import BaseWebSearchProvider
from tools.web_tools_rescue import _rescue_eligible

ROOT = Path(os.environ["HERMES_HOME"])
ARTICLE = "A plain test article about bread, read from this machine. " * 20
KEYS = ("TAVILY_API_KEY", "PERPLEXITY_API_KEY", "EXA_API_KEY", "PARALLEL_API_KEY", "KEENABLE_API_KEY",
        "FIRECRAWL_API_KEY", "FIRECRAWL_API_URL", "SEARXNG_URL", "BRAVE_SEARCH_API_KEY", "TOOL_GATEWAY_USER_TOKEN",
        "FIRECRAWL_GATEWAY_URL", "TOOL_GATEWAY_DOMAIN")
ENGINE_NAMES = ("Hermes", "Exa", "Parallel", "Firecrawl", "Keenable", "DuckDuckGo")


@pytest.fixture
def home(tmp_path, monkeypatch):
    """A fresh engine home per test, no web key anywhere; the free tier is off unless a test turns it on (no network)."""
    h = ROOT / "web-extract" / tmp_path.name
    h.mkdir(parents=True)
    monkeypatch.setenv("HERMES_HOME", str(h))
    # Earlier tests in the same process may leave the process marked as a profile multiplexer (keys unreadable).
    monkeypatch.setattr(secret_scope, "_MULTIPLEX_ACTIVE", False)
    for k in KEYS:
        monkeypatch.delenv(k, raising=False)

    home = Home(h)
    home.write()
    wt._ensure_web_plugins_loaded()
    return home


class Home:
    def __init__(self, path: Path):
        self.path = path

    def write(self, **config) -> None:
        config.setdefault("web", {}).setdefault("keyless_fallback", False)
        (self.path / "config.yaml").write_text(json.dumps(config), encoding="utf-8")  # JSON is YAML


@pytest.fixture
def page():
    """A local test page (the owner allows private addresses for it)."""
    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            body = f"<html><head><title>Bread</title></head><body><main><p>{ARTICLE}</p></main></body></html>".encode()
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *a):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    yield f"http://127.0.0.1:{server.server_address[1]}/bread"
    server.shutdown()


@pytest.fixture
def private_ok(monkeypatch):
    monkeypatch.setattr(url_safety, "_allow_private_resolved", True)
    monkeypatch.setattr(url_safety, "_cached_allow_private", True)


def extract(url: str) -> dict:
    return json.loads(asyncio.run(wt.web_extract_tool([url], "markdown")))


def test_no_keys_reads_with_nisso(home, page, private_ok, monkeypatch):
    monkeypatch.setattr(wt, "_ddgs_package_importable", lambda: True)  # the original bug: ddgs picked for extract
    home.write(security={"allow_private_urls": True})
    assert wt._get_extract_backend() == "nisso"
    out = extract(page)
    assert "search-only" not in json.dumps(out)
    [entry] = out["results"]
    assert entry["error"] is None and entry["title"] == "Bread"
    assert "A plain test article about bread" in entry["content"]


def test_shared_ddgs_no_longer_errors(home, page, private_ok, monkeypatch):
    monkeypatch.setattr(wt, "_ddgs_package_importable", lambda: True)
    home.write(web={"backend": "ddgs"}, security={"allow_private_urls": True})
    assert wt._get_extract_backend() == "nisso"
    [entry] = extract(page)["results"]
    assert entry["error"] is None and "A plain test article about bread" in entry["content"]


def test_firecrawl_key_keeps_firecrawl(home, monkeypatch):
    monkeypatch.setenv("FIRECRAWL_API_KEY", "fc-test")
    assert wt._get_extract_backend() == "firecrawl"


def test_tavily_key_keeps_tavily(home, monkeypatch):
    monkeypatch.setenv("TAVILY_API_KEY", "tvly-test")
    assert wt._get_extract_backend() == "tavily"


def test_a_configured_extract_backend_is_kept(home, monkeypatch):
    home.write(web={"backend": "tavily"})
    assert wt._get_extract_backend() == "tavily"


def test_strict_pin_unchanged(home):
    home.write(web={"extract_backend": "tavily"})
    assert wt._get_extract_backend() == "tavily"
    out = extract("https://1.1.1.1/")  # a public address without a name: no lookup
    text = json.dumps(out)
    assert "TAVILY_API_KEY" in text, text
    assert "Nisso" not in text


def test_search_never_resolves_to_nisso(home, monkeypatch):
    monkeypatch.setattr(wt, "_ddgs_package_importable", lambda: False)
    assert wt._get_search_backend() != "nisso"
    assert wt._autodetect_backend() != "nisso"
    home.write(web={"keyless_fallback": True})
    assert wt._get_search_backend() != "nisso"


def test_web_extract_tool_is_listed(home, monkeypatch):
    monkeypatch.setattr(wt, "_ddgs_package_importable", lambda: False)
    assert wt.check_web_api_key() is True


def test_no_rescue_for_nisso(home):
    provider = get_provider("nisso")
    assert provider is not None and provider.display_name == "Nisso page reader"
    assert provider.supports_extract() and not provider.supports_search() and provider.is_available()
    assert _rescue_eligible(provider) is False


def test_texts_name_no_engine():
    import plugins.web.nisso_fetch as plugin
    provider = get_provider("nisso")
    texts = [provider.display_name]
    root = Path(plugin.__file__).parent
    for f in sorted(root.glob("*.py")) + [root / "plugin.yaml"]:
        if f.suffix == ".yaml":
            texts.append(f.read_text(encoding="utf-8"))
            continue
        texts += [n.value for n in ast.walk(ast.parse(f.read_text(encoding="utf-8")))
                  if isinstance(n, ast.Constant) and isinstance(n.value, str)]
    for t in texts:
        for name in ENGINE_NAMES:
            assert name not in t, (name, t)


def test_a_share_reads_strictly(home, page, private_ok, monkeypatch):
    """A share's bot never reaches this machine's own addresses, even when the owner allows private addresses."""
    share = ROOT / "profiles" / f"share-{os.urandom(8).hex()}"
    share.mkdir(parents=True)
    monkeypatch.setenv("HERMES_HOME", str(share))
    Home(share).write(security={"allow_private_urls": True})
    [entry] = extract(page)["results"]
    assert entry["error"] == "Blocked: only ports 80 and 443 are allowed"
    assert ARTICLE[:20] not in entry["content"]


def test_strict_mode_counts_pages_and_refuses_past_the_cap(home, page, private_ok):
    from datetime import date
    home.write(web={"nisso_fetch": {"strict": True}}, security={"allow_private_urls": True})
    (home.path / "nisso-fetch-budget.json").write_text(json.dumps({"day": date.today().isoformat(), "pages": 200}))
    [entry] = extract(page)["results"]
    assert entry["error"] == "This share has read its 200 pages for today."


def test_several_urls_keep_their_order(home, page, private_ok):
    home.write(security={"allow_private_urls": True})
    urls = [f"{page}?n={i}" for i in range(5)]
    out = extract_many(urls)["results"]
    assert [r["url"] for r in out] == urls
    assert all(r["error"] is None and ARTICLE[:20] in r["content"] for r in out)


def extract_many(urls: list[str]) -> dict:
    return json.loads(asyncio.run(wt.web_extract_tool(urls, "markdown")))


@pytest.mark.parametrize(("key", "backend"), [("FIRECRAWL_API_KEY", "firecrawl"), ("TAVILY_API_KEY", "tavily")])
@pytest.mark.parametrize("shared", ["ddgs", "searxng", "brave-free"])
def test_a_search_only_shared_backend_beside_a_key_uses_the_keyed_extractor(home, monkeypatch, key, backend, shared):
    monkeypatch.setenv(key, "test-key")
    home.write(web={"backend": shared})
    assert wt._get_extract_backend() == backend


class OwnReader(BaseWebSearchProvider):
    NAME = "own-reader"
    DISPLAY_NAME = "Own reader"
    EXTRACT = True

    def is_available(self) -> bool:
        return True

    def supports_search(self) -> bool:
        return False


def test_an_own_keyed_extract_only_plugin_is_kept(home, monkeypatch):
    monkeypatch.setitem(registry._providers, "own-reader", OwnReader())
    assert wt._get_extract_backend() == "own-reader"


STRICT_REFUSAL = "Blocked: only ports 80 and 443 are allowed"


def test_without_the_jail_an_owner_home_reads_as_the_owner(home, page, private_ok, monkeypatch):
    """A pack without the jail plugin (the Linux core pack, the owner's VPS)."""
    monkeypatch.setitem(sys.modules, "plugins.nisso_jail.rules", None)  # ModuleNotFoundError, as when it is absent
    home.write(security={"allow_private_urls": True})
    [entry] = extract(page)["results"]
    assert entry["error"] is None and ARTICLE[:20] in entry["content"]


def test_without_the_jail_the_share_flag_reads_strictly(home, page, private_ok, monkeypatch):
    monkeypatch.setitem(sys.modules, "plugins.nisso_jail.rules", None)
    home.write(web={"nisso_fetch": {"strict": True}}, security={"allow_private_urls": True})
    [entry] = extract(page)["results"]
    assert entry["error"] == STRICT_REFUSAL


def test_a_jail_that_does_not_import_reads_strictly(home, page, private_ok, monkeypatch):
    import types
    monkeypatch.setitem(sys.modules, "plugins.nisso_jail.rules", types.ModuleType("plugins.nisso_jail.rules"))  # no is_share
    home.write(security={"allow_private_urls": True})
    [entry] = extract(page)["results"]
    assert entry["error"] == STRICT_REFUSAL


def test_share_is_strict_even_with_allow_private(home, monkeypatch):
    """The LAN, the Tailscale range and this machine stay closed to a share, though the owner allows private addresses.
    Port 80 everywhere, so the address check decides and not the port rule."""
    share = ROOT / "profiles" / f"share-{os.urandom(8).hex()}"
    share.mkdir(parents=True)
    monkeypatch.setenv("HERMES_HOME", str(share))
    monkeypatch.setattr(url_safety, "_allow_private_resolved", True)
    monkeypatch.setattr(url_safety, "_cached_allow_private", True)
    Home(share).write(security={"allow_private_urls": True}, web={"nisso_fetch": {"strict": True}})
    urls = ["http://192.168.1.1/", "http://100.100.1.1/", "http://127.0.0.1/"]
    out = extract_many(urls)["results"]
    assert [r["url"] for r in out] == urls
    for entry in out:
        assert entry["error"] == "Blocked: this address is not on the public internet", entry
        assert not entry["content"]


def test_share_daily_cap(home, monkeypatch):
    """A share home with the jail present and no config flag: the share path is strict on its own."""
    from datetime import date
    share = ROOT / "profiles" / f"share-{os.urandom(8).hex()}"
    share.mkdir(parents=True)
    monkeypatch.setenv("HERMES_HOME", str(share))
    Home(share).write()
    (share / "nisso-fetch-budget.json").write_text(json.dumps({"day": date.today().isoformat(), "pages": 200}))
    [entry] = extract("http://example.com/")["results"]
    assert entry["error"] == "This share has read its 200 pages for today."


# -- owner mode follows the engine's own private-address rules ---------------------------------------------------------

def _names(monkeypatch, answers: dict[str, str]):
    """socket.getaddrinfo for both the engine's own check and the page reader: these names answer these addresses."""
    import socket
    real = socket.getaddrinfo

    def fake(host, port, *a, **k):
        if host in answers:
            ip = answers[host]
            family = socket.AF_INET6 if ":" in ip else socket.AF_INET
            return [(family, socket.SOCK_STREAM, 6, "", (ip, port or 0))]
        return real(host, port, *a, **k)

    monkeypatch.setattr(socket, "getaddrinfo", fake)


def _served(monkeypatch):
    """The page reader's connections go to an in-process server; returns the addresses it was asked to dial."""
    import httpx
    # the plugin as the engine loaded it (under a name of its own), not a second import of the files
    package = type(get_provider("nisso")).__module__.rpartition(".")[0]
    fetch_mod = sys.modules[f"{package}.fetch"]
    dialed = []
    body = f"<html><head><title>Bread</title></head><body><main><p>{ARTICLE}</p></main></body></html>".encode()

    def handler(request):
        dialed.append(request.url.host)
        return httpx.Response(200, headers={"Content-Type": "text/html; charset=utf-8"}, stream=httpx.ByteStream(body))

    monkeypatch.setattr(fetch_mod, "_TRANSPORT", httpx.MockTransport(handler))
    return dialed


def _engine_policy(monkeypatch):
    """Let the engine resolve its policy from this test's home and environment, not an earlier test's cache."""
    monkeypatch.setattr(url_safety, "_allow_private_resolved", False)
    monkeypatch.setattr(url_safety, "_fake_ip_resolved", False)


def test_owner_behind_a_fake_ip_proxy_reads_pages(home, monkeypatch):
    """A TUN proxy answering every name from 198.18.0.0/15, declared in security.fake_ip_ranges, as the engine reads it."""
    _engine_policy(monkeypatch)
    home.write(security={"fake_ip_ranges": ["198.18.0.0/15"]})
    _names(monkeypatch, {"bread.example": "198.18.0.7"})
    dialed = _served(monkeypatch)
    [entry] = extract("http://bread.example/")["results"]
    assert entry["error"] is None, entry
    assert ARTICLE[:20] in entry["content"]
    assert dialed == ["198.18.0.7"]


def test_owner_without_the_declaration_is_blocked_on_a_fake_ip(home, monkeypatch):
    _engine_policy(monkeypatch)
    _names(monkeypatch, {"bread.example": "198.18.0.7"})
    dialed = _served(monkeypatch)
    out = get_provider("nisso").extract(["http://bread.example/"])
    assert out[0]["error"] == "Blocked: this address is not on the public internet"
    assert dialed == []


@pytest.mark.parametrize("target", ["http://169.254.169.254/latest/meta-data/", "http://meta.example/latest/",
                                    "http://[::ffff:169.254.169.254]/", "http://169.254.10.1/"])
def test_metadata_address_blocked_even_with_allow_private(home, private_ok, monkeypatch, target):
    """The engine always blocks cloud metadata and link-local addresses; so does the page reader in owner mode."""
    home.write(security={"allow_private_urls": True})
    _names(monkeypatch, {"meta.example": "169.254.169.254"})
    dialed = _served(monkeypatch)
    [entry] = get_provider("nisso").extract([target])  # the provider itself, past the engine's own check
    assert entry["error"] == "Blocked: this address is not on the public internet", entry
    assert not entry["content"] and dialed == []


@pytest.mark.parametrize(("env", "config"), [({"HERMES_ALLOW_PRIVATE_URLS": "true"}, {}),
                                             ({}, {"browser": {"allow_private_urls": True}})])
def test_owner_private_addresses_as_the_engine_allows_them(home, page, monkeypatch, env, config):
    """The engine's spellings of the switch: the environment variable and the older browser key."""
    _engine_policy(monkeypatch)
    for k, v in env.items():
        monkeypatch.setenv(k, v)
    home.write(**config)
    [entry] = get_provider("nisso").extract([page])
    assert entry.get("error") is None, entry
    assert ARTICLE[:20] in entry["content"]


def test_a_share_ignores_fake_ip_ranges(home, monkeypatch):
    _engine_policy(monkeypatch)
    home.write(security={"fake_ip_ranges": ["198.18.0.0/15"]}, web={"nisso_fetch": {"strict": True}})
    _names(monkeypatch, {"bread.example": "198.18.0.7"})
    dialed = _served(monkeypatch)
    [entry] = get_provider("nisso").extract(["http://bread.example/"])
    assert entry["error"] == "Blocked: this address is not on the public internet"
    assert dialed == []


# -- a batch never runs into the engine's extract timeout --------------------------------------------------------------

def _plugin_module(name: str):
    package = type(get_provider("nisso")).__module__.rpartition(".")[0]
    return sys.modules[f"{package}.{name}"]


def _fake_reads(monkeypatch, slow: set[str], release: threading.Event, seconds: float = 0.0):
    """reader.read stand-in: every URL loads after *seconds*, the *slow* ones only once *release* is set."""
    import time
    started = []

    def read(url, **kwargs):
        started.append(url)
        if url in slow:
            release.wait(30)
        elif seconds:
            time.sleep(seconds)
        return {"url": url, "title": "Bread", "content": ARTICLE, "raw_content": ARTICLE,
                "metadata": {"sourceURL": url, "title": "Bread"}}

    monkeypatch.setattr(_plugin_module("provider").reader, "read", read)
    return started


def test_five_urls_are_read_at_once(home, monkeypatch):
    import time
    urls = [f"https://example.com/{i}" for i in range(5)]
    _fake_reads(monkeypatch, set(), threading.Event(), seconds=1.0)
    started = time.monotonic()
    out = get_provider("nisso").extract(urls)
    assert time.monotonic() - started < 1.8  # one round, not two
    assert [r["url"] for r in out] == urls and all(not r.get("error") for r in out)


def test_a_slow_page_does_not_cost_the_finished_ones(home, monkeypatch):
    """Past the engine's web.extract_timeout the engine would replace every entry with its own timeout error; the
    provider stops a little earlier and keeps the pages it has."""
    import time
    home.write(web={"keyless_fallback": False, "extract_timeout": 3})
    urls = [f"https://example.com/{i}" for i in range(5)]
    release = threading.Event()
    _fake_reads(monkeypatch, {urls[2]}, release)
    try:
        started = time.monotonic()
        out = extract_many(urls)["results"]
        took = time.monotonic() - started
    finally:
        release.set()
    assert 1.5 < took < 3, took
    assert [r["url"] for r in out] == urls
    for i, entry in enumerate(out):
        if i == 2:
            assert entry["error"] == _plugin_module("provider").SLOW_REFUSAL
            assert not entry["content"]
        else:
            assert entry["error"] is None and ARTICLE[:20] in entry["content"]
    text = json.dumps(out)
    assert "timed out after" not in text
    for name in ENGINE_NAMES:
        assert name not in text


def test_no_extract_timeout_means_no_deadline(home, monkeypatch):
    home.write(web={"keyless_fallback": False, "extract_timeout": 0})
    assert _plugin_module("provider")._deadline_seconds() is None
