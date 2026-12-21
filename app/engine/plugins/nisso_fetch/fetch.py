"""HTTP fetch for the Nisso page reader.

Every hop (the first URL and each redirect target) is resolved and checked by the address guard, and the connection
goes to one of the checked IPs: the URL host is rewritten to the IP, the real name travels in the Host header and, for
https, as the TLS server name (so the certificate is still verified against the real name). httpx never resolves a
name itself, so DNS rebinding between the check and the connection is not possible.

Limits: MAX_REDIRECTS hops, MAX_BYTES of decoded body, TOTAL_SECONDS wall clock for the whole call (resolution of every
hop included).
"""
from __future__ import annotations

import dataclasses
import ipaddress
import socket
import threading
import time
import zlib
from collections.abc import Callable, Iterator
from dataclasses import dataclass
from typing import Literal

import httpcore
import httpx

from .address import IP, Blocked, is_public, resolve_checked

MAX_REDIRECTS = 5
MAX_BYTES = 5 * 1024 * 1024
CONNECT_SECONDS = 10
TOTAL_SECONDS = 30
USER_AGENT = "Mozilla/5.0 (compatible; NissoPageReader/1.0)"

_REDIRECTS = (301, 302, 303, 307, 308)
_CHUNK = 64 * 1024
_TRANSPORT: httpx.BaseTransport | None = None  # tests put an httpx.MockTransport here

Kind = Literal["network", "timeout", "too_many_redirects", "blocked", "scheme"]


@dataclass(frozen=True)
class Fetched:
    url: str
    status: int
    content_type: str
    charset: str | None
    body: bytes
    truncated: bool
    private: bool = False  # some hop went to an address that is not public (owner mode); never sent to the free tier


class FetchError(Exception):
    """Bot-facing failure; .kind says which. .private: some hop had gone to an address that is not public."""

    def __init__(self, kind: Kind, message: str, *, private: bool = False):
        super().__init__(message)
        self.kind = kind
        self.private = private


def _timeout(*, private: bool = False) -> FetchError:
    return FetchError("timeout", "The page took too long to load", private=private)


class _Sockets:
    """The sockets of one fetch, so the caller's thread can tear them down at the deadline.

    shutdown() (not close()) wakes a thread blocked reading the socket on Linux as well as macOS, and leaves the file
    descriptor to its owner, so no other socket can be hit by a reused descriptor.
    """

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._socks: list[socket.socket] = []
        self._killed = False

    def add(self, sock: socket.socket | None) -> None:
        if sock is None:
            return
        with self._lock:
            self._socks.append(sock)
            killed = self._killed
        if killed:  # connected after the deadline
            self._shutdown(sock)

    def kill(self) -> None:
        with self._lock:
            self._killed = True
            socks = list(self._socks)
        for sock in socks:
            self._shutdown(sock)

    @staticmethod
    def _shutdown(sock: socket.socket) -> None:
        try:
            sock.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass


class _TrackedStream(httpcore.NetworkStream):
    def __init__(self, inner: httpcore.NetworkStream, sockets: _Sockets):
        self._inner = inner
        self._sockets = sockets
        sockets.add(inner.get_extra_info("socket"))

    def read(self, max_bytes: int, timeout: float | None = None) -> bytes:
        return self._inner.read(max_bytes, timeout)

    def write(self, buffer: bytes, timeout: float | None = None) -> None:
        self._inner.write(buffer, timeout)

    def close(self) -> None:
        self._inner.close()

    def start_tls(self, ssl_context, server_hostname=None, timeout=None) -> httpcore.NetworkStream:
        # the TLS socket replaces (detaches) the plain one, so it is tracked again
        return _TrackedStream(self._inner.start_tls(ssl_context, server_hostname, timeout), self._sockets)

    def get_extra_info(self, info: str):
        return self._inner.get_extra_info(info)


class _TrackedBackend(httpcore.SyncBackend):
    def __init__(self, sockets: _Sockets):
        self._sockets = sockets

    def connect_tcp(self, *args, **kwargs) -> httpcore.NetworkStream:
        return _TrackedStream(super().connect_tcp(*args, **kwargs), self._sockets)


class _Transport(httpx.HTTPTransport):
    """httpx's own transport on a connection pool whose sockets are tracked (httpx has no option for the backend)."""

    def __init__(self, sockets: _Sockets):  # noqa: super().__init__ would build a second pool
        self._pool = httpcore.ConnectionPool(
            ssl_context=httpx.create_ssl_context(trust_env=False),
            max_keepalive_connections=0,  # no connection reuse across hops / TLS names
            network_backend=_TrackedBackend(sockets),
        )


def fetch(url: str, *, strict: bool, allow_private: bool, ip_ok: Callable[[IP], bool] | None = None) -> Fetched:
    """Fetch one page. HTTP errors (status >= 400) are returned, not raised. *ip_ok*: see address.resolve_checked."""
    deadline = time.monotonic() + TOTAL_SECONDS
    cancel = threading.Event()
    sockets = _Sockets()
    box: dict = {}
    seen = {"private": False}

    def work() -> None:
        try:
            box["ok"] = _fetch(url, strict=strict, allow_private=allow_private, ip_ok=ip_ok, deadline=deadline,
                               cancel=cancel, sockets=sockets, seen=seen)
        except BaseException as e:  # handed to the caller's thread
            box["err"] = e

    # The worker keeps the wall clock exact even where nothing else has a timeout (getaddrinfo, a server that drips
    # bytes or headers: httpx's read timeout restarts on every read). At the deadline its sockets are shut down, which
    # wakes a blocked read, and it ends at once. Only a resolution in progress cannot be interrupted; that thread ends
    # when the system resolver gives up, and it opens no connection afterwards.
    worker = threading.Thread(target=work, name="nisso-page-reader", daemon=True)
    worker.start()
    worker.join(max(0.0, deadline - time.monotonic()))
    if worker.is_alive():
        cancel.set()
        sockets.kill()
        raise _timeout(private=seen["private"])
    if "err" in box:
        err = box["err"]
        if isinstance(err, FetchError):
            err.private = err.private or seen["private"]
        raise err
    return dataclasses.replace(box["ok"], private=seen["private"])


def _fetch(url: str, *, strict: bool, allow_private: bool, ip_ok: Callable[[IP], bool] | None, deadline: float,
           cancel: threading.Event, sockets: _Sockets, seen: dict) -> Fetched:
    try:
        current = httpx.URL(url)
    except (httpx.InvalidURL, TypeError, ValueError):
        raise FetchError("scheme", "This is not a valid web address") from None

    with httpx.Client(
        trust_env=False,
        follow_redirects=False,
        timeout=httpx.Timeout(TOTAL_SECONDS, connect=CONNECT_SECONDS),
        transport=_TRANSPORT or _Transport(sockets),
    ) as client:
        for hop in range(MAX_REDIRECTS + 1):
            _check_time(deadline, cancel)
            response = _send(client, current, strict=strict, allow_private=allow_private, ip_ok=ip_ok,
                             deadline=deadline, cancel=cancel, seen=seen)
            try:
                location = response.headers.get("location")
                if response.status_code in _REDIRECTS and location:
                    if hop == MAX_REDIRECTS:
                        raise FetchError("too_many_redirects", f"The page redirected more than {MAX_REDIRECTS} times")
                    try:
                        current = current.join(location)
                    except (httpx.InvalidURL, ValueError):
                        raise FetchError("network", "The page redirected to an invalid address") from None
                    continue
                body, truncated = _read_body(response, deadline, cancel)
                media, _, _ = response.headers.get("content-type", "").partition(";")
                charset = response.charset_encoding
                return Fetched(
                    url=str(current),
                    status=response.status_code,
                    content_type=media.strip().lower(),
                    charset=charset.strip().lower() if charset else None,
                    body=body,
                    truncated=truncated,
                )
            except httpx.TimeoutException:
                raise _timeout() from None
            except httpx.HTTPError:
                raise FetchError("network", "The page could not be loaded") from None
            finally:
                response.close()
    raise AssertionError("unreachable")


def _check_time(deadline: float, cancel: threading.Event) -> None:
    if cancel.is_set() or time.monotonic() >= deadline:
        raise _timeout()


def _send(client: httpx.Client, url: httpx.URL, *, strict: bool, allow_private: bool,
          ip_ok: Callable[[IP], bool] | None, deadline: float, cancel: threading.Event,
          seen: dict) -> httpx.Response:
    if url.scheme not in ("http", "https"):
        raise FetchError("scheme", "Only http and https web addresses can be read")
    host = url.raw_host.decode("ascii")  # IDNA form, IPv6 without brackets
    if not host:
        raise FetchError("scheme", "This is not a valid web address")
    port = url.port or (443 if url.scheme == "https" else 80)
    try:
        ips = resolve_checked(host, port, strict=strict, allow_private=allow_private, ip_ok=ip_ok)
    except Blocked as e:
        raise FetchError("blocked", str(e)) from None
    if not all(is_public(ipaddress.ip_address(ip)) for ip in ips):
        seen["private"] = True  # an internal address: this URL is never handed to an outside service
    _check_time(deadline, cancel)  # resolution has no timeout of its own

    host_header = f"[{host}]" if ":" in host else host
    if url.port is not None:
        host_header += f":{url.port}"
    remaining = max(0.001, deadline - time.monotonic())
    request = client.build_request(
        "GET",
        url.copy_with(host=ips[0]),
        headers={
            "Host": host_header,
            "User-Agent": USER_AGENT,
            "Accept": "text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.8",
            "Accept-Encoding": "gzip, deflate",
        },
        extensions={"sni_hostname": host} if url.scheme == "https" else None,
        timeout=httpx.Timeout(remaining, connect=min(CONNECT_SECONDS, remaining)),
    )
    client.cookies.clear()  # cookies would be filed under the IP, not the site
    try:
        return client.send(request, stream=True)
    except httpx.TimeoutException:
        raise _timeout() from None
    except httpx.HTTPError:
        raise FetchError("network", "The page could not be loaded") from None


def _read_body(response: httpx.Response, deadline: float, cancel: threading.Event) -> tuple[bytes, bool]:
    """Decoded body up to MAX_BYTES. Decompression is bounded per step, so a compression bomb never inflates whole."""
    chunks: Iterator[bytes] = response.iter_raw()  # no chunk size: every network read comes through, so the
    # deadline is checked after each one (a chunk size would buffer until it fills)
    encodings = [e.strip().lower() for e in response.headers.get("content-encoding", "").split(",")]
    for enc in reversed([e for e in encodings if e and e != "identity"]):
        if enc in ("gzip", "x-gzip"):
            chunks = _inflate(chunks, zlib.MAX_WBITS | 16)
        elif enc == "deflate":
            chunks = _inflate(chunks, None)
        # anything else was not asked for; passed through unchanged, as httpx does
    body = bytearray()
    try:
        for piece in chunks:
            _check_time(deadline, cancel)
            room = MAX_BYTES - len(body)
            if len(piece) > room:
                body += piece[:room]
                return bytes(body), True
            body += piece
    except zlib.error:
        raise FetchError("network", "The page could not be decoded") from None
    return bytes(body), False


def _inflate(chunks: Iterator[bytes], wbits: int | None) -> Iterator[bytes]:
    d = None
    head = b""  # "deflate": the first bytes, until there are enough to tell the two forms apart
    for chunk in chunks:
        if d is None:
            if wbits is None:  # "deflate" is zlib-wrapped by the standard, raw deflate in practice too
                head += chunk
                if len(head) < 2:  # a network read can bring a single byte
                    continue
                chunk, head = head, b""
                wbits = _deflate_wbits(chunk)
            d = zlib.decompressobj(wbits)
        buf = chunk
        while not d.eof:
            out = d.decompress(buf, _CHUNK)
            if out:
                yield out
            buf = d.unconsumed_tail
            if not buf and len(out) < _CHUNK:
                break
        if d.eof:
            return  # data after the end of the stream is ignored, as httpx does
    if d is None and head:  # the whole body was one byte
        d = zlib.decompressobj(_deflate_wbits(head))
        out = d.decompress(head)
        if out:
            yield out
    if d is not None:
        tail = d.flush()
        if tail:
            yield tail


def _deflate_wbits(head: bytes) -> int:
    zlib_header = len(head) >= 2 and head[0] & 0x0F == 8 and (head[0] << 8 | head[1]) % 31 == 0
    return zlib.MAX_WBITS if zlib_header else -zlib.MAX_WBITS
