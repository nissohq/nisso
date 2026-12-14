"""What a share allows: nisso-share.json. Anything doubtful is refused."""

from __future__ import annotations

import json
import os
from pathlib import Path

import pytest
from nisso_jail import rules
from nisso_jail.rules import RulesError

SHARE = "0123456789abcdef"
GOOD = {
    "version": 1,
    "shareId": SHARE,
    "guestName": "Anna",
    "tools": ["read_file", "memory_search"],
    "mcpServers": ["github"],
    "memory": {"mode": "shared", "home": "/abs/home", "agentId": "kira"},
}
OWN = {"mode": "own", "home": None, "agentId": None}
MISSING = object()


@pytest.fixture
def home(tmp_path: Path) -> Path:
    h = tmp_path / f"share-{SHARE}"
    h.mkdir()
    return h


def write(home: Path, **changes) -> Path:
    data = {k: v for k, v in (GOOD | changes).items() if v is not MISSING}
    (home / "nisso-share.json").write_text(json.dumps(data), encoding="utf-8")
    return home


def test_a_good_file_loads(home):
    got = rules.load(write(home))
    assert got == rules.ShareRules(SHARE, "Anna", frozenset({"read_file", "memory_search"}), frozenset({"github"}), "shared")


@pytest.mark.parametrize("changes", [{"memory": OWN}, {"tools": []}, {"mcpServers": []}])
def test_other_good_files_load(home, changes):
    rules.load(write(home, **changes))


@pytest.mark.parametrize("text", ["", "{", "[]", "null", '"x"', "[" * 200_000, b"\xff\xfe"])
def test_a_broken_file_is_refused(home, text):
    (home / "nisso-share.json").write_bytes(text if isinstance(text, bytes) else text.encode())
    with pytest.raises(RulesError):
        rules.load(home)


def test_a_missing_file_or_home_is_refused(home):
    for where in (home, home / "nowhere"):
        with pytest.raises(RulesError):
            rules.load(where)


@pytest.mark.parametrize("changes", [
    *({"version": v} for v in (2, 0, True, 1.0, "1", None, MISSING)),
    *({"shareId": v} for v in ("f" * 16, "0123", SHARE.upper(), SHARE + "\n", 1, None, MISSING)),
    *({"guestName": v} for v in (1, None, MISSING)),
    *({key: v} for key in ("tools", "mcpServers") for v in (["read_file", 1], [None], [["x"]], [""], "read_file", {"read_file": 1}, None, MISSING)),
    *({"memory": v} for v in (
        None, MISSING, "own", {}, {**OWN, "mode": "all"}, {**OWN, "mode": ["own"]}, {**OWN, "home": "/x"}, {**OWN, "agentId": "x"},
        {"mode": "shared", "home": None, "agentId": "kira"}, {"mode": "read", "home": "rel", "agentId": "kira"},
        {"mode": "read", "home": "/x", "agentId": ""}, {"mode": "read", "home": "/x"})),
])
def test_a_bad_field_is_refused(home, changes):
    with pytest.raises(RulesError):
        rules.load(write(home, **changes))


@pytest.mark.parametrize("value, server", [(MISSING, None), (None, None), ("nisso_guest", "nisso_guest")])
def test_the_guests_own_server(home, value, server):
    assert rules.load(write(home, guestServer=value)).guest_server == server


@pytest.mark.parametrize("value", ["github", "", "nisso_guest\n", 1, True, ["nisso_guest"], {}])
def test_a_bad_guest_server_is_refused(home, value):
    with pytest.raises(RulesError):
        rules.load(write(home, guestServer=value))


def test_the_guests_server_name_is_never_one_of_the_owners(home):
    with pytest.raises(RulesError):
        rules.load(write(home, mcpServers=["github", "nisso_guest"]))


def test_the_rules_of_another_directory_are_refused(tmp_path):
    for name in ("share-" + "f" * 16, SHARE, "kira"):
        h = tmp_path / name
        h.mkdir()
        with pytest.raises(RulesError):
            rules.load(write(h))


def test_a_link_is_refused(home, tmp_path):
    write(home)
    (home / "nisso-share.json").rename(tmp_path / "real.json")
    (home / "nisso-share.json").symlink_to(tmp_path / "real.json")
    with pytest.raises(RulesError):
        rules.load(home)


@pytest.mark.parametrize("what", ["folder", "pipe"])
def test_something_that_is_no_file_is_refused(home, what):
    path = home / "nisso-share.json"
    path.mkdir() if what == "folder" else os.mkfifo(path)
    with pytest.raises(RulesError):
        rules.load(home)


def test_what_is_a_share(tmp_path):
    assert rules.is_share(tmp_path / f"share-{SHARE}")  # also when nothing of it is left
    for name in ("share-anna", "share-", "share-0123", f"share-{SHARE}0", f"share-{SHARE.upper()}", f"my-share-{SHARE}",
                 f"share-{SHARE}\n", "kira"):
        assert not rules.is_share(tmp_path / name), name


@pytest.mark.parametrize("file", ["nisso-share.json", "nisso-jail.json"])
@pytest.mark.parametrize("how", ["file", "broken link"])
def test_either_rule_file_makes_a_share(tmp_path, file, how):
    h = tmp_path / "share-anna"
    h.mkdir()
    (h / file).write_text("") if how == "file" else (h / file).symlink_to(tmp_path / "nowhere")
    assert rules.is_share(h)


def test_a_link_to_a_share_is_a_share(tmp_path):
    (tmp_path / f"share-{SHARE}").mkdir()
    (tmp_path / "alias").symlink_to(tmp_path / f"share-{SHARE}")
    assert rules.is_share(tmp_path / "alias")


def test_loaded_is_written_only_in_a_share(home, tmp_path):
    rules.mark_loaded(home)
    assert json.loads((home / "nisso-jail.loaded").read_text()) == {"pid": os.getpid(), "version": 1}
    assert [p.name for p in home.iterdir()] == ["nisso-jail.loaded"]
    owners = tmp_path / "share-anna"
    owners.mkdir()
    rules.mark_loaded(owners)
    rules.mark_loaded(tmp_path / f"share-{'f' * 16}")  # gone: not made again
    assert not list(owners.iterdir()) and not (tmp_path / f"share-{'f' * 16}").exists()


def test_loaded_replaces_a_link_and_does_not_follow_it(home, tmp_path):
    target = tmp_path / "target"
    target.write_text("mine")
    (home / "nisso-jail.loaded").symlink_to(target)
    rules.mark_loaded(home)
    assert target.read_text() == "mine" and not (home / "nisso-jail.loaded").is_symlink()
