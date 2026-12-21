"""Address guard of the Nisso page reader (no network: getaddrinfo is patched)."""
import socket

import pytest

from nisso_fetch import address
from nisso_fetch.address import Blocked, resolve_checked

_REAL_LOCAL_ADDRESSES = address.local_addresses


def _gai(*ips):
    def fake(host, port, *a, **k):
        return [(socket.AF_INET6 if ":" in ip else socket.AF_INET, socket.SOCK_STREAM, 6, "", (ip, port)) for ip in ips]
    return fake


@pytest.fixture(autouse=True)
def _no_local(monkeypatch):
    monkeypatch.setattr(address, "local_addresses", lambda: frozenset())


@pytest.mark.parametrize("host", [
    "127.0.0.1", "localhost", "0.0.0.0", "[::1]", "[::]", "2130706433", "0x7f.0.0.1", "127.1",
    "017700000001", "[::ffff:127.0.0.1]", "[::ffff:10.0.0.1]", "[::127.0.0.1]",
    "[2002:7f00:0001::]", "[2001:0:4136:e378:8000:63bf:3fff:fdd2]",
    "10.0.0.5", "192.168.1.1", "100.100.1.1", "[fd12::1]", "[fe80::1]", "169.254.169.254",
    "[fd00:ec2::254]", "224.0.0.1", "240.0.0.1", "0x7f.1", "localhost.",
])
def test_blocks_non_public_forms(host):
    with pytest.raises(Blocked):
        resolve_checked(host.strip("[]"), 443, strict=True, allow_private=False)


def test_blocks_mixed_public_private_name(monkeypatch):
    monkeypatch.setattr(socket, "getaddrinfo", _gai("93.184.216.34", "10.0.0.1"))
    with pytest.raises(Blocked):
        resolve_checked("example.com", 443, strict=True, allow_private=False)


def test_owner_mode_follows_allow_private():
    with pytest.raises(Blocked):
        resolve_checked("127.0.0.1", 80, strict=False, allow_private=False)
    assert resolve_checked("127.0.0.1", 80, strict=False, allow_private=True) == ["127.0.0.1"]


def test_strict_ignores_allow_private():
    with pytest.raises(Blocked):
        resolve_checked("127.0.0.1", 80, strict=True, allow_private=True)


def test_strict_ports(monkeypatch):
    monkeypatch.setattr(socket, "getaddrinfo", _gai("93.184.216.34"))
    assert resolve_checked("example.com", 443, strict=True, allow_private=False) == ["93.184.216.34"]
    with pytest.raises(Blocked):
        resolve_checked("example.com", 8080, strict=True, allow_private=False)
    assert resolve_checked("example.com", 8080, strict=False, allow_private=False) == ["93.184.216.34"]


@pytest.mark.parametrize("host", ["intranet", "nas.local", "x.internal", "a.localhost", "b.lan", "c.home.arpa"])
def test_strict_bare_and_local_names(monkeypatch, host):
    monkeypatch.setattr(socket, "getaddrinfo", _gai("93.184.216.34"))
    with pytest.raises(Blocked):
        resolve_checked(host, 443, strict=True, allow_private=False)


def test_strict_blocks_own_interface_address(monkeypatch):
    monkeypatch.setattr(address, "local_addresses", lambda: frozenset({ipaddress.ip_address("203.0.113.7")}))
    monkeypatch.setattr(socket, "getaddrinfo", _gai("203.0.113.7"))
    with pytest.raises(Blocked):
        resolve_checked("me.example.com", 443, strict=True, allow_private=False)


class _Interfaces:
    """psutil.net_if_addrs with addresses that can change, and a clock that can move."""

    def __init__(self, monkeypatch, *addrs):
        import psutil
        from types import SimpleNamespace

        self.addrs = list(addrs)
        self.now = 1000.0
        self.reads = 0

        def net_if_addrs():
            self.reads += 1
            return {"en0": [SimpleNamespace(family=socket.AF_INET6 if ":" in a else socket.AF_INET, address=a)
                            for a in self.addrs]}

        monkeypatch.setattr(psutil, "net_if_addrs", net_if_addrs)
        monkeypatch.setattr(address, "_clock", lambda: self.now)
        monkeypatch.setattr(address, "_local_cache", None)
        monkeypatch.setattr(address, "local_addresses", _REAL_LOCAL_ADDRESSES)


def test_own_address_is_read_again_after_it_changes(monkeypatch):
    """macOS rotates temporary IPv6 addresses: a cached list would let a guest reach the new one."""
    nics = _Interfaces(monkeypatch, "2001:db8:1::aaaa")
    monkeypatch.setattr(address, "is_public", lambda ip: True)  # documentation addresses stand in for public ones
    monkeypatch.setattr(socket, "getaddrinfo", _gai("2001:db8:1::bbbb"))
    assert resolve_checked("me.example.com", 443, strict=True, allow_private=False) == ["2001:db8:1::bbbb"]
    nics.addrs = ["2001:db8:1::bbbb"]
    nics.now += 5  # still cached
    assert resolve_checked("me.example.com", 443, strict=True, allow_private=False) == ["2001:db8:1::bbbb"]
    nics.now += address.LOCAL_TTL_SECONDS
    with pytest.raises(Blocked):
        resolve_checked("me.example.com", 443, strict=True, allow_private=False)
    assert nics.reads == 2


@pytest.mark.parametrize(("own", "answer"), [
    ("2001:db8::7", "2001:0db8:0000::0007"),  # another spelling of the same address
    ("2001:db8::7%en0", "2001:db8::7"),  # a scope on the interface address
    ("203.0.113.7", "::ffff:203.0.113.7"),  # this machine's IPv4 in an IPv6 answer
])
def test_own_address_is_compared_as_an_address(monkeypatch, own, answer):
    _Interfaces(monkeypatch, own)
    monkeypatch.setattr(address, "is_public", lambda ip: True)
    monkeypatch.setattr(socket, "getaddrinfo", _gai(answer))
    with pytest.raises(Blocked):
        resolve_checked("me.example.com", 443, strict=True, allow_private=False)


def test_public_passes(monkeypatch):
    monkeypatch.setattr(socket, "getaddrinfo", _gai("93.184.216.34"))
    assert resolve_checked("example.com", 443, strict=True, allow_private=False) == ["93.184.216.34"]


def test_unresolvable_is_blocked(monkeypatch):
    def boom(*a, **k):
        raise socket.gaierror("nope")
    monkeypatch.setattr(socket, "getaddrinfo", boom)
    with pytest.raises(Blocked):
        resolve_checked("nonexistent.example.com", 443, strict=True, allow_private=False)


import ipaddress

_NON_PUBLIC_IPS = [
    "127.0.0.1", "::1", "::", "::ffff:127.0.0.1", "::ffff:10.0.0.1", "::127.0.0.1", "::10.0.0.1",
    "2002:7f00:0001::", "2002:0a00:0001::", "2001:0:4136:e378:8000:63bf:3fff:fdd2",
    "2001:0:4136:e378:8000:63bf:f5ff:fffe", "64:ff9b::7f00:1", "64:ff9b::a00:1",
    "fd12::1", "fe80::1", "fd00:ec2::254", "169.254.169.254", "100.100.1.1", "10.0.0.5",
]


@pytest.mark.parametrize("text", _NON_PUBLIC_IPS)
def test_is_public_false(text):
    assert address.is_public(ipaddress.ip_address(text)) is False


@pytest.mark.parametrize("text", ["2606:4700:4700::1111", "93.184.216.34", "::ffff:93.184.216.34"])
def test_is_public_true(text):
    assert address.is_public(ipaddress.ip_address(text)) is True


@pytest.mark.parametrize("text", _NON_PUBLIC_IPS)
def test_resolved_non_public_blocked_via_dotted_name(monkeypatch, text):
    monkeypatch.setattr(socket, "getaddrinfo", _gai(text))
    with pytest.raises(Blocked):
        resolve_checked("evil.example.com", 443, strict=True, allow_private=False)


@pytest.mark.parametrize("ip", ["192.168.1.1", "10.0.0.5", "100.100.1.1"])
def test_strict_blocks_lan_even_if_allow_private(monkeypatch, ip):
    monkeypatch.setattr(socket, "getaddrinfo", _gai(ip))
    with pytest.raises(Blocked):
        resolve_checked("lan.example.com", 443, strict=True, allow_private=True)


# -- owner mode with the engine's rule (the provider passes it in) ----------------------------------------------------

def test_owner_mode_judges_each_address_with_the_given_rule(monkeypatch):
    seen = []

    def rule(ip):
        seen.append(str(ip))
        return str(ip) != "198.18.0.9"

    monkeypatch.setattr(socket, "getaddrinfo", _gai("198.18.0.7"))
    assert resolve_checked("fake.example", 443, strict=False, allow_private=False, ip_ok=rule) == ["198.18.0.7"]
    monkeypatch.setattr(socket, "getaddrinfo", _gai("198.18.0.7", "198.18.0.9"))
    with pytest.raises(Blocked):
        resolve_checked("fake.example", 443, strict=False, allow_private=True, ip_ok=rule)
    assert seen == ["198.18.0.7", "198.18.0.7", "198.18.0.9"]


def test_strict_mode_never_asks_the_owner_rule(monkeypatch):
    def rule(ip):
        raise AssertionError("strict mode consulted the owner's rule")

    monkeypatch.setattr(socket, "getaddrinfo", _gai("198.18.0.7"))
    with pytest.raises(Blocked):
        resolve_checked("fake.example", 443, strict=True, allow_private=False, ip_ok=rule)
    monkeypatch.setattr(socket, "getaddrinfo", _gai("93.184.216.34"))
    assert resolve_checked("example.com", 443, strict=True, allow_private=False, ip_ok=rule) == ["93.184.216.34"]
