"""Address guard for the Nisso page reader (SSRF protection).

Decides which hosts/addresses may be fetched. Always checks the *resolved*
addresses (never the host text), so decimal/hex/short IPv4 forms and DNS
names pointing at private addresses are handled the way the resolver sees them.
"""
from __future__ import annotations

import ipaddress
import socket
import threading
import time
from collections.abc import Callable

IP = ipaddress.IPv4Address | ipaddress.IPv6Address

_NOT_PUBLIC = [ipaddress.ip_network(n) for n in (
    "100.64.0.0/10", "fc00::/7", "fe80::/10", "169.254.169.254/32", "fd00:ec2::254/128",
    "192.0.0.0/24", "198.18.0.0/15", "64:ff9b:1::/48",
)]
_LOCAL_SUFFIXES = (".local", ".internal", ".localhost", ".lan", ".home.arpa")
_STRICT_PORTS = (80, 443)
# How long this machine's own addresses are trusted before they are read again (macOS rotates temporary IPv6).
LOCAL_TTL_SECONDS = 30.0
_clock = time.monotonic
_local_lock = threading.Lock()
_local_cache: tuple[float, frozenset[IP]] | None = None


class Blocked(Exception):
    """Bot-facing refusal."""


def _embedded_v4(ip: ipaddress.IPv6Address) -> list[ipaddress.IPv4Address]:
    out = []
    if ip.ipv4_mapped:
        out.append(ip.ipv4_mapped)
    if ip.sixtofour:
        out.append(ip.sixtofour)
    if ip.teredo:
        server, client = ip.teredo
        out += [server, client]
    if int(ip) >> 32 == 0 and int(ip) > 1:  # IPv4-compatible ::a.b.c.d
        out.append(ipaddress.IPv4Address(int(ip) & 0xFFFFFFFF))
    nat64 = ipaddress.ip_network("64:ff9b::/96")
    if ip in nat64:
        out.append(ipaddress.IPv4Address(int(ip) & 0xFFFFFFFF))
    return out


def is_public(ip: IP) -> bool:
    if isinstance(ip, ipaddress.IPv6Address):
        if not all(is_public(v4) for v4 in _embedded_v4(ip)):
            return False
    if (ip.is_loopback or ip.is_private or ip.is_link_local or ip.is_multicast
            or ip.is_reserved or ip.is_unspecified):
        return False
    return not any(ip in net for net in _NOT_PUBLIC if net.version == ip.version)


def local_addresses() -> frozenset[IP]:
    """This machine's interface addresses, read again after LOCAL_TTL_SECONDS."""
    global _local_cache
    now = _clock()
    with _local_lock:
        cached = _local_cache
        if cached is not None and now - cached[0] < LOCAL_TTL_SECONDS:
            return cached[1]
    import psutil

    found: set[IP] = set()
    for addrs in psutil.net_if_addrs().values():
        for a in addrs:
            if a.family in (socket.AF_INET, socket.AF_INET6):
                try:
                    found.add(ipaddress.ip_address(a.address.split("%", 1)[0]))
                except ValueError:
                    continue
    result = frozenset(found)
    with _local_lock:
        _local_cache = (now, result)
    return result


def _is_local(ip: IP, local: frozenset[IP]) -> bool:
    if ip in local:
        return True
    return isinstance(ip, ipaddress.IPv6Address) and any(v4 in local for v4 in _embedded_v4(ip))


def resolve_checked(host: str, port: int, *, strict: bool, allow_private: bool,
                    ip_ok: Callable[[IP], bool] | None = None) -> list[str]:
    """The checked addresses of *host*, or Blocked. Strict mode has its own fixed rules. In owner mode *ip_ok* (the
    engine's own private-address rule, passed in by the provider) judges each address when given; otherwise only
    public addresses pass, or every address with *allow_private*."""
    name = host.strip().rstrip(".").lower()
    if not name:
        raise Blocked("Blocked: empty host")
    if strict:
        if port not in _STRICT_PORTS:
            raise Blocked("Blocked: only ports 80 and 443 are allowed")
        if "." not in name or name.endswith(_LOCAL_SUFFIXES):
            raise Blocked("Blocked: this address is not on the public internet")
    try:
        infos = socket.getaddrinfo(name, port, type=socket.SOCK_STREAM)
    except (socket.gaierror, UnicodeError, OSError):
        raise Blocked("Blocked: the host name could not be resolved") from None
    ips: list[str] = []
    for info in infos:
        text = info[4][0].split("%", 1)[0]
        if text not in ips:
            ips.append(text)
    if not ips:
        raise Blocked("Blocked: the host name could not be resolved")
    local = local_addresses() if strict else frozenset()
    for text in ips:
        ip = ipaddress.ip_address(text)
        if strict:
            if not is_public(ip) or _is_local(ip, local):
                raise Blocked("Blocked: this address is not on the public internet")
        elif ip_ok is not None:
            if not ip_ok(ip):
                raise Blocked("Blocked: this address is not on the public internet")
        elif not allow_private and not is_public(ip):
            raise Blocked("Blocked: this address is not on the public internet")
    return ips
