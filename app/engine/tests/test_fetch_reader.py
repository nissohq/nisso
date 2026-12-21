"""Per-URL decision and the daily cap of the Nisso page reader (no network)."""
import os
from datetime import date, timedelta

import pytest

from nisso_fetch import budget, reader
from nisso_fetch.fetch import Fetched, FetchError

HINT = "This page needs a real browser; open it with the browser tool."
URL = "https://example.com/a"
ARTICLE = "<html><head><title>T</title></head><body><main><p>" + ("Real article text. " * 60) + "</p></main></body></html>"
SHELL = "<html><head><title>App</title></head><body><div id='root'></div><p>Loading</p></body></html>"


def _f(body=ARTICLE, status=200, ctype="text/html", url=URL):
    if isinstance(body, str):
        body = body.encode()
    return Fetched(url=url, status=status, content_type=ctype, charset="utf-8", body=body, truncated=False)


class Spy:
    def __init__(self, entry=None):
        self.calls = []
        self.entry = entry or {"url": URL, "title": "Free", "content": "from free", "raw_content": "from free",
                               "metadata": {"sourceURL": URL, "title": "Free"}}

    def __call__(self, url):
        self.calls.append(url)
        return self.entry


def _fetcher(result):
    def fn(url, *, strict, allow_private, ip_ok=None):
        if isinstance(result, Exception):
            raise result
        return result
    return fn


def _read(result, keyless):
    return reader.read(URL, strict=True, allow_private=False, keyless=keyless, fetcher=_fetcher(result))


def test_article_uses_own_fetch_only():
    spy = Spy()
    out = _read(_f(), spy)
    assert spy.calls == []
    assert "Real article text." in out["content"]
    assert out["metadata"] == {"sourceURL": URL, "title": "T"}


def test_owner_rule_goes_to_the_fetch():
    got = {}

    def fetcher(url, *, strict, allow_private, ip_ok=None):
        got["ip_ok"] = ip_ok
        return _f()

    rule = lambda ip: True  # noqa: E731
    reader.read(URL, strict=False, allow_private=False, keyless=None, fetcher=fetcher, ip_ok=rule)
    assert got["ip_ok"] is rule


def test_final_url_is_source_url():
    out = _read(_f(url="https://example.com/final"), None)
    assert out["metadata"]["sourceURL"] == "https://example.com/final"


def test_plain_text_short_is_valid():
    spy = Spy()
    out = _read(_f("ok", ctype="text/plain"), spy)
    assert spy.calls == [] and out["content"] == "ok"


def test_js_shell_goes_to_free_tier():
    spy = Spy()
    out = _read(_f(SHELL), spy)
    assert spy.calls == [URL]
    assert out["content"] == "from free"
    assert out["metadata"]["source"] == "free tier"


def test_pdf_goes_to_free_tier():
    spy = Spy()
    out = _read(_f(b"%PDF-1.4 x", ctype="application/pdf"), spy)
    assert spy.calls == [URL] and out["content"] == "from free"


@pytest.mark.parametrize("kind", ["blocked", "scheme"])
def test_blocked_never_goes_to_free_tier(kind):
    spy = Spy()
    out = _read(FetchError(kind, "That address is not allowed."), spy)
    assert spy.calls == []
    assert out["error"] == "That address is not allowed."


@pytest.mark.parametrize("kind", ["network", "timeout", "too_many_redirects"])
def test_network_failures_go_to_free_tier(kind):
    spy = Spy()
    out = _read(FetchError(kind, "x"), spy)
    assert spy.calls == [URL] and out["content"] == "from free"


@pytest.mark.parametrize("kind", ["network", "timeout", "too_many_redirects"])
def test_a_private_address_never_goes_to_free_tier(kind):
    """An owner's LAN page that refuses the connection stays on this machine: its address is never sent out."""
    spy = Spy()
    out = _read(FetchError(kind, "x", private=True), spy)
    assert spy.calls == [] and out["error"] == HINT


@pytest.mark.parametrize("fetched", [
    _f("denied", status=403), _f(SHELL), _f(b"%PDF-1.4 x", ctype="application/pdf"),
], ids=["403", "js-shell", "pdf"])
def test_a_private_page_never_goes_to_free_tier(fetched):
    import dataclasses
    spy = Spy()
    out = _read(dataclasses.replace(fetched, private=True), spy)
    assert spy.calls == []
    assert out.get("error") == HINT or out["metadata"]["note"] == HINT


def test_image_never_goes_to_free_tier():
    spy = Spy()
    out = _read(_f(b"\x89PNG", ctype="image/png"), spy)
    assert spy.calls == []
    assert out["error"] == "This is not a web page (image/png). Download it or open it with the browser tool."


@pytest.mark.parametrize("status", [404, 410, 500])
def test_http_errors_are_the_pages_answer(status):
    spy = Spy()
    out = _read(_f("gone", status=status), spy)
    assert spy.calls == []
    assert out["error"] == f"HTTP {status} from origin"


@pytest.mark.parametrize("status", [403, 429, 503])
def test_403_goes_to_free_tier(status):
    spy = Spy()
    out = _read(_f("denied", status=status), spy)
    assert spy.calls == [URL] and out["content"] == "from free"


def test_free_tier_off_returns_own_with_browser_hint():
    out = _read(_f(SHELL), None)
    assert "error" not in out
    assert out["metadata"]["note"] == HINT
    assert out["metadata"]["sourceURL"] == URL


def test_free_tier_off_without_own_result_is_hint_error():
    out = _read(FetchError("network", "x"), None)
    assert out["error"] == HINT


def test_free_tier_failure_text_is_not_shown():
    spy = Spy({"error": "Exa keyless tier rate-limited; pinned to paid tiers"})
    out = _read(_f(SHELL), spy)
    assert "Exa" not in str(out)
    assert out["metadata"]["note"] == HINT
    out = _read(FetchError("timeout", "x"), spy)
    assert out["error"] == HINT


def test_free_tier_exception_is_not_shown():
    def boom(url):
        raise RuntimeError("Exa exploded")
    out = _read(_f(SHELL), boom)
    assert "Exa" not in str(out) and out["metadata"]["note"] == HINT


def test_budget_counts_and_resets(tmp_path):
    d = date(2026, 12, 20)
    assert all(budget.take(tmp_path, today=d) for _ in range(200))
    assert budget.take(tmp_path, today=d) is False
    assert budget.take(tmp_path, today=d + timedelta(days=1)) is True


def test_budget_corrupt_file_starts_over(tmp_path):
    (tmp_path / "nisso-fetch-budget.json").write_text("{nope")
    assert budget.take(tmp_path, today=date(2026, 12, 20)) is True


def test_budget_refuses_a_link(tmp_path):
    target = tmp_path / "elsewhere"
    target.write_text("{}")
    os.symlink(target, tmp_path / "nisso-fetch-budget.json")
    with pytest.raises(OSError):
        budget.take(tmp_path)


def test_free_tier_empty_content_is_a_failure():
    spy = Spy({"url": URL, "title": "", "content": "  \n", "raw_content": "", "metadata": {}})
    out = _read(_f(SHELL), spy)
    assert out["metadata"]["note"] == HINT and "source" not in out["metadata"]


def _hammer(tmp_path, threads, each, limit):
    import threading
    results, errors = [], []

    def work():
        try:
            for _ in range(each):
                results.append(budget.take(tmp_path, limit=limit, today=date(2026, 12, 20)))
        except Exception as e:  # noqa: BLE001
            errors.append(e)
    ts = [threading.Thread(target=work) for _ in range(threads)]
    [t.start() for t in ts]
    [t.join() for t in ts]
    return results, errors


def test_budget_threads_count_exactly(tmp_path):
    import json
    results, errors = _hammer(tmp_path, 8, 20, 1000)
    assert errors == [] and all(results)
    assert json.loads((tmp_path / "nisso-fetch-budget.json").read_text())["pages"] == 160


def test_budget_threads_respect_limit(tmp_path):
    results, errors = _hammer(tmp_path, 8, 30, 200)
    assert errors == [] and results.count(True) == 200
