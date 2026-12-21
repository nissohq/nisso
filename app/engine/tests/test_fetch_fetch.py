"""HTTP fetch of the Nisso page reader: pinned addresses, redirects, size and time limits.

No internet: a local http.server on 127.0.0.1 (owner mode, allow_private=True), or httpx.MockTransport where the
outgoing request itself is inspected. Strict-mode tests patch resolve_checked.
"""
from __future__ import annotations

import gzip
import ipaddress
import socket
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import httpx
import pytest

from nisso_fetch import fetch as fetch_mod
from nisso_fetch.address import resolve_checked as real_resolve_checked
from nisso_fetch.fetch import MAX_BYTES, Fetched, FetchError, fetch

_STOP = threading.Event()
_BOMB = gzip.compress(b"\0" * (50 * 1024 * 1024), compresslevel=9)


class _Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *a):
        pass

    def _send(self, status, body=b"", headers=()):
        self.send_response(status)
        for k, v in headers:
            self.send_header(k, v)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        path, _, query = self.path.partition("?")
        if path == "/page":
            self._send(200, "<p>árvíztűrő</p>".encode("iso-8859-2"),
                       [("Content-Type", "Text/HTML; Charset=ISO-8859-2")])
        elif path == "/to-page":
            self._send(302, headers=[("Location", "/page")])
        elif path == "/see-other":
            self._send(303, headers=[("Location", "/page")])
        elif path == "/to-private":
            self._send(302, headers=[("Location", "http://10.0.0.1/")])
        elif path == "/loop":
            self._send(302, headers=[("Location", "/loop")])
        elif path == "/chain":
            n = int(query or "0")
            self._send(302 if n < 5 else 200, b"" if n < 5 else b"end",
                       [("Location", f"/chain?{n + 1}")] if n < 5 else [("Content-Type", "text/plain")])
        elif path == "/big":
            self._send(200, b"a" * (6 * 1024 * 1024), [("Content-Type", "text/plain")])
        elif path == "/bomb":
            self._send(200, _BOMB, [("Content-Type", "text/html"), ("Content-Encoding", "gzip")])
        elif path == "/slow":
            _STOP.wait(40)
            self._send(200, b"late")
        elif path == "/slow-hop":
            time.sleep(0.4)
            self._send(302, headers=[("Location", "/slow-hop")])
        elif path == "/drip":
            self.send_response(200)
            self.send_header("Content-Type", "text/plain")
            self.send_header("Content-Length", "1000")
            self.end_headers()
            for _ in range(1000):
                if _STOP.wait(0.2):
                    return
                try:
                    self.wfile.write(b"x")
                    self.wfile.flush()
                except OSError:
                    return
        elif path == "/drip-headers":
            try:
                self.wfile.write(b"HTTP/1.1 200 OK\r\nX-Slow: ")
                self.wfile.flush()
                for _ in range(1000):
                    if _STOP.wait(0.2):
                        return
                    self.wfile.write(b"x")
                    self.wfile.flush()
            except OSError:
                return
        elif path == "/missing":
            self._send(404, b"not here", [("Content-Type", "text/html")])
        else:
            self._send(500)


class _Server(ThreadingHTTPServer):
    daemon_threads = True

    def handle_error(self, request, client_address):
        pass  # the reader hangs up at the size cap or the deadline; that is expected here


@pytest.fixture(scope="module")
def server():
    _STOP.clear()
    srv = _Server(("127.0.0.1", 0), _Handler)
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    yield f"http://127.0.0.1:{srv.server_address[1]}"
    _STOP.set()
    srv.shutdown()
    srv.server_close()


def owner(url):
    return fetch(url, strict=False, allow_private=True)


# -- basics -----------------------------------------------------------------------------------------------------------

def test_reads_a_page(server):
    got = owner(server + "/page")
    assert isinstance(got, Fetched)
    assert got.status == 200
    assert got.content_type == "text/html"
    assert got.charset == "iso-8859-2"
    assert got.body.decode("iso-8859-2") == "<p>árvíztűrő</p>"
    assert got.truncated is False
    assert got.url == server + "/page"


def test_404_is_returned(server):
    got = owner(server + "/missing")
    assert got.status == 404
    assert got.body == b"not here"


@pytest.mark.parametrize("url", ["ftp://example.org/file", "file:///etc/passwd", "javascript:alert(1)"])
def test_ftp_is_refused(url):
    with pytest.raises(FetchError) as e:
        fetch(url, strict=False, allow_private=True)
    assert e.value.kind == "scheme"


def test_follows_redirect_and_reports_final_url(server):
    got = owner(server + "/to-page")
    assert got.status == 200
    assert got.url == server + "/page"


def test_303_is_followed(server):
    assert owner(server + "/see-other").url == server + "/page"


def test_five_redirects_are_allowed(server):
    got = owner(server + "/chain")
    assert got.status == 200 and got.body == b"end"


# -- redirects and the address guard ----------------------------------------------------------------------------------

def test_redirect_into_private_is_blocked_in_strict(server, monkeypatch):
    calls = []

    def fake(host, port, *, strict, allow_private, **k):
        calls.append((host, strict))
        if host == "127.0.0.1":  # the test server itself; everything else gets the real strict check
            return ["127.0.0.1"]
        return real_resolve_checked(host, port, strict=strict, allow_private=allow_private, **k)

    monkeypatch.setattr(fetch_mod, "resolve_checked", fake)
    with pytest.raises(FetchError) as e:
        fetch(server + "/to-private", strict=True, allow_private=True)
    assert e.value.kind == "blocked"
    assert "not on the public internet" in str(e.value)
    assert calls == [("127.0.0.1", True), ("10.0.0.1", True)]


def test_strict_blocks_the_first_hop_too():
    with pytest.raises(FetchError) as e:
        fetch("http://127.0.0.1/", strict=True, allow_private=True)
    assert e.value.kind == "blocked"


def test_owner_rule_reaches_every_hop(monkeypatch):
    rules = []

    def resolve(host, port, *, strict, allow_private, ip_ok=None):
        rules.append((host, ip_ok))
        return ["93.184.215.14"]

    def responder(request):
        if request.headers["host"] == "a.example":
            return _resp(301, {"Location": "https://b.example/next"})
        return _resp(200, {"Content-Type": "text/plain"}, b"b")

    _capture(monkeypatch, {}, responder)
    monkeypatch.setattr(fetch_mod, "resolve_checked", resolve)
    rule = lambda ip: True  # noqa: E731
    fetch("http://a.example/", strict=False, allow_private=False, ip_ok=rule)
    assert rules == [("a.example", rule), ("b.example", rule)]


def test_a_public_page_is_not_private(monkeypatch):
    _capture(monkeypatch, {"example.org": ["93.184.215.14"]})
    assert fetch("https://example.org/", strict=False, allow_private=False).private is False


def test_a_private_hop_marks_the_page(monkeypatch):
    def responder(request):
        if request.headers["host"] == "a.example":
            return _resp(302, {"Location": "http://nas.example/x"})
        return _resp(200, {"Content-Type": "text/plain"}, b"b")

    _capture(monkeypatch, {"a.example": ["93.184.215.14"], "nas.example": ["192.168.1.20"]}, responder)
    assert fetch("http://a.example/", strict=False, allow_private=True).private is True


def test_a_private_address_that_refuses_is_marked(monkeypatch):
    def refuse(request):
        if request.headers["host"] == "a.example":
            return _resp(302, {"Location": "http://nas.example/x"})
        raise httpx.ConnectError("refused")

    _capture(monkeypatch, {"a.example": ["93.184.215.14"], "nas.example": ["192.168.1.20"]}, refuse)
    with pytest.raises(FetchError) as e:
        fetch("http://a.example/", strict=False, allow_private=True)
    assert e.value.kind == "network" and e.value.private is True
    _capture(monkeypatch, {"example.org": ["93.184.215.14"]}, refuse)
    with pytest.raises(FetchError) as e:
        fetch("http://example.org/", strict=False, allow_private=True)
    assert e.value.private is False


def test_a_private_address_that_times_out_is_marked(server, monkeypatch):
    monkeypatch.setattr(fetch_mod, "TOTAL_SECONDS", 1)
    with pytest.raises(FetchError) as e:
        owner(server + "/slow")
    assert e.value.kind == "timeout" and e.value.private is True


def test_redirect_loop_stops_after_five(server):
    started = time.monotonic()
    with pytest.raises(FetchError) as e:
        owner(server + "/loop")
    assert e.value.kind == "too_many_redirects"
    assert time.monotonic() - started < 5


def test_no_second_dns_lookup(server, monkeypatch):
    """The connection goes to the checked IP; a name is never handed to the resolver again (DNS rebinding)."""
    port = int(server.rsplit(":", 1)[1])
    real_gai = socket.getaddrinfo

    def only_literals(host, *a, **k):
        try:
            ipaddress.ip_address(host)
        except ValueError:
            raise AssertionError(f"name resolved again: {host}") from None
        return real_gai(host, *a, **k)

    monkeypatch.setattr(fetch_mod, "resolve_checked", lambda host, port, **k: ["127.0.0.1"])
    monkeypatch.setattr(socket, "getaddrinfo", only_literals)
    got = fetch(f"http://rebind.example:{port}/to-page", strict=False, allow_private=True)
    assert got.status == 200
    assert got.url == f"http://rebind.example:{port}/page"


# -- the outgoing request ---------------------------------------------------------------------------------------------

def _resp(status, headers=None, body=b""):
    """A streaming response, as a real transport gives (httpx.Response(content=...) arrives already read)."""
    return httpx.Response(status, headers=headers, stream=httpx.ByteStream(body))


def _capture(monkeypatch, ips_by_host, responder=None):
    sent = []

    def handler(request):
        sent.append(request)
        if responder:
            return responder(request)
        return _resp(200, {"Content-Type": "text/html"}, b"ok")

    monkeypatch.setattr(fetch_mod, "_TRANSPORT", httpx.MockTransport(handler))
    monkeypatch.setattr(fetch_mod, "resolve_checked", lambda host, port, **k: ips_by_host[host])
    return sent


def test_https_uses_the_hostname_for_tls(monkeypatch):
    sent = _capture(monkeypatch, {"example.org": ["93.184.215.14"]})
    got = fetch("https://example.org/a?b=1", strict=True, allow_private=False)
    req = sent[0]
    assert req.url.host == "93.184.215.14"
    assert req.url.scheme == "https"
    assert req.url.raw_path == b"/a?b=1"
    assert req.extensions["sni_hostname"] == "example.org"
    assert req.headers["host"] == "example.org"
    assert got.url == "https://example.org/a?b=1"


def test_ipv6_address_is_bracketed(monkeypatch):
    sent = _capture(monkeypatch, {"example.org": ["2606:2800:21f:cb07:6820:80da:af6b:8b2c"]})
    fetch("http://example.org:8080/", strict=False, allow_private=False)
    req = sent[0]
    assert str(req.url) == "http://[2606:2800:21f:cb07:6820:80da:af6b:8b2c]:8080/"
    assert req.headers["host"] == "example.org:8080"


def test_idn_host_header_is_ascii(monkeypatch):
    sent = _capture(monkeypatch, {"xn--bcher-kva.example": ["93.184.215.14"]})
    fetch("https://bücher.example/", strict=True, allow_private=False)
    assert sent[0].headers["host"] == "xn--bcher-kva.example"
    assert sent[0].extensions["sni_hostname"] == "xn--bcher-kva.example"


def test_generic_user_agent_and_no_identifiers(monkeypatch):
    sent = _capture(monkeypatch, {"example.org": ["93.184.215.14"]})
    fetch("https://example.org/", strict=True, allow_private=False)
    h = sent[0].headers
    assert h["user-agent"] == "Mozilla/5.0 (compatible; NissoPageReader/1.0)"
    assert "cookie" not in h and "authorization" not in h


def test_every_hop_is_resolved_and_pinned(monkeypatch):
    def responder(request):
        if request.headers["host"] == "a.example":
            return _resp(301, {"Location": "https://b.example/next"})
        return _resp(200, {"Content-Type": "text/plain"}, b"b")

    sent = _capture(monkeypatch, {"a.example": ["93.184.215.14"], "b.example": ["2001:4860:4860::8888"]}, responder)
    got = fetch("http://a.example/", strict=True, allow_private=False)
    assert [str(r.url) for r in sent] == ["http://93.184.215.14/", "https://[2001:4860:4860::8888]/next"]
    assert sent[1].extensions["sni_hostname"] == "b.example"
    assert got.url == "https://b.example/next"


def test_redirect_to_ftp_is_refused(monkeypatch):
    _capture(monkeypatch, {"example.org": ["93.184.215.14"]},
             lambda r: _resp(302, {"Location": "ftp://example.org/x"}))
    with pytest.raises(FetchError) as e:
        fetch("https://example.org/", strict=True, allow_private=False)
    assert e.value.kind == "scheme"


def test_network_error_is_mapped(monkeypatch):
    def boom(request):
        raise httpx.ConnectError("refused")

    _capture(monkeypatch, {"example.org": ["93.184.215.14"]}, boom)
    with pytest.raises(FetchError) as e:
        fetch("https://example.org/", strict=True, allow_private=False)
    assert e.value.kind == "network"


# -- size limits ------------------------------------------------------------------------------------------------------

def test_six_mb_body_is_truncated(server):
    got = owner(server + "/big")
    assert len(got.body) == MAX_BYTES == 5 * 1024 * 1024
    assert got.truncated is True


def test_gzip_bomb_is_capped(server):
    import tracemalloc

    tracemalloc.start()
    try:
        got = owner(server + "/bomb")
        _, peak = tracemalloc.get_traced_memory()
    finally:
        tracemalloc.stop()
    assert len(got.body) == MAX_BYTES
    assert got.truncated is True
    assert set(got.body) == {0}
    assert peak < 3 * MAX_BYTES  # the body itself plus small chunks; never the 50 MB inflated whole


class _Chunks(httpx.SyncByteStream):
    def __init__(self, chunks):
        self._chunks = chunks

    def __iter__(self):
        yield from self._chunks


@pytest.mark.parametrize("wrapped", [True, False], ids=["zlib", "raw"])
@pytest.mark.parametrize("first", [0, 1, 2], ids=["whole", "one-byte-first", "two-bytes-first"])
def test_deflate_in_small_first_chunks(monkeypatch, wrapped, first):
    """The zlib header (2 bytes) decides zlib-wrapped or raw deflate; a 1-byte first network read must not decide it."""
    import zlib

    text = b"<p>" + b"deflated text " * 200 + b"</p>"
    c = zlib.compressobj(wbits=zlib.MAX_WBITS if wrapped else -zlib.MAX_WBITS)
    data = c.compress(text) + c.flush()
    chunks = [data[:first], data[first:]] if first else [data]
    _capture(monkeypatch, {"example.org": ["93.184.215.14"]},
             lambda r: httpx.Response(200, headers={"Content-Type": "text/html", "Content-Encoding": "deflate"},
                                      stream=_Chunks(chunks)))
    got = fetch("https://example.org/", strict=True, allow_private=False)
    assert got.body == text


# -- time limits ------------------------------------------------------------------------------------------------------

def test_slow_server_times_out(server, monkeypatch):
    monkeypatch.setattr(fetch_mod, "TOTAL_SECONDS", 1)
    started = time.monotonic()
    with pytest.raises(FetchError) as e:
        owner(server + "/slow")
    assert e.value.kind == "timeout"
    assert time.monotonic() - started < 3


def test_dripping_body_hits_the_total_limit(server, monkeypatch):
    monkeypatch.setattr(fetch_mod, "TOTAL_SECONDS", 1)
    started = time.monotonic()
    with pytest.raises(FetchError) as e:
        owner(server + "/drip")
    assert e.value.kind == "timeout"
    assert time.monotonic() - started < 3


def _reader_threads():
    return {t for t in threading.enumerate() if t.name == "nisso-page-reader" and t.is_alive()}


@pytest.mark.parametrize("path", ["/drip", "/drip-headers"])
def test_background_reader_ends_after_the_timeout(server, monkeypatch, path):
    """The bot gets its answer at the deadline and the connection is torn down too: no thread or socket lingers."""
    monkeypatch.setattr(fetch_mod, "TOTAL_SECONDS", 1)
    before = _reader_threads()
    with pytest.raises(FetchError) as e:
        owner(server + path)
    assert e.value.kind == "timeout"
    for _ in range(40):
        if not (_reader_threads() - before):
            break
        time.sleep(0.05)
    assert not (_reader_threads() - before)


def test_deadline_spans_all_hops(server, monkeypatch):
    monkeypatch.setattr(fetch_mod, "TOTAL_SECONDS", 1)
    started = time.monotonic()
    with pytest.raises(FetchError) as e:
        owner(server + "/slow-hop")  # 0.4 s per hop: each hop alone is fine, together they pass 1 s
    assert e.value.kind == "timeout"
    assert time.monotonic() - started < 3


def test_slow_resolution_counts_toward_the_deadline(monkeypatch):
    monkeypatch.setattr(fetch_mod, "TOTAL_SECONDS", 1)

    def slow(host, port, **k):
        time.sleep(5)
        return ["93.184.215.14"]

    monkeypatch.setattr(fetch_mod, "resolve_checked", slow)
    started = time.monotonic()
    with pytest.raises(FetchError) as e:
        fetch("https://example.org/", strict=True, allow_private=False)
    assert e.value.kind == "timeout"
    assert time.monotonic() - started < 2


def test_slow_resolution_on_a_later_hop(monkeypatch):
    monkeypatch.setattr(fetch_mod, "TOTAL_SECONDS", 1)

    def resolve(host, port, **k):
        if host == "b.example":
            time.sleep(0.8)
        return ["93.184.215.14"]

    monkeypatch.setattr(fetch_mod, "resolve_checked", resolve)

    def handler(request):
        time.sleep(0.4)
        if request.headers["host"] == "a.example":
            return _resp(302, {"Location": "http://b.example/"})
        return _resp(200, body=b"b")

    monkeypatch.setattr(fetch_mod, "_TRANSPORT", httpx.MockTransport(handler))
    with pytest.raises(FetchError) as e:
        fetch("http://a.example/", strict=True, allow_private=False)
    assert e.value.kind == "timeout"
