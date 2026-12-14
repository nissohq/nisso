"""The jail policy: which folder a shared bot may be locked into. Anything doubtful is refused."""

from __future__ import annotations

import json
import os
import sys
from pathlib import Path

import pytest

if sys.platform != "darwin":
    pytest.skip("the jail is macOS only", allow_module_level=True)

from nisso_jail.policy import PolicyError, load

SHARE = "abcd1234"


@pytest.fixture
def home(tmp_path: Path, monkeypatch) -> Path:
    """A fake $HOME, with the protected folders in it."""
    h = (tmp_path / "Users" / "me").resolve()
    for d in (".ssh/x", "Library", ".hermes/skills", "real"):
        (h / d).mkdir(parents=True)
    (h / "link").symlink_to(h / "real")
    monkeypatch.setenv("HOME", str(h))
    return h


_UNSET = object()


def profile(home: Path, folder="~/real", raw=_UNSET, **fields) -> Path:
    """A profile home with a policy in it. A leading ~ in `folder` means the fake home."""
    p = home / "profiles" / "share-1"
    p.mkdir(parents=True, exist_ok=True)
    folder = str(folder)
    if folder.startswith("~"):
        folder = str(home) + folder[1:]
    text = json.dumps({"shareId": SHARE, "folder": folder, "write": True, **fields}) if raw is _UNSET else raw
    if text is not None:
        (p / "nisso-jail.json").write_text(text, encoding="utf-8")
    return p


def test_loads_a_good_policy(home):
    p = profile(home)
    got = load(p)
    assert (got.share_id, got.folder, got.write) == (SHARE, home / "real", True)
    assert got.tmp == p / "jail-tmp"
    assert got.tmp.stat().st_mode & 0o777 == 0o700
    assert got.skills is None


def test_skills_folder_is_used_when_it_exists(home):
    p = profile(home)
    (p / "skills").mkdir()
    assert load(p).skills == p / "skills"


@pytest.mark.parametrize("target", ["~", "~/profiles", "~/profiles/share-1"])
def test_skills_link_that_would_expose_secrets_is_refused(home, target):
    p = profile(home)
    (p / "skills").symlink_to(str(home) + target[1:])
    with pytest.raises(PolicyError):
        load(p)


@pytest.mark.parametrize("bad", ["/", "~", "~/..", "~/.ssh", "~/.ssh/x", "~/Library", "~/.hermes/skills"])
def test_refuses_protected_folders(home, bad):
    with pytest.raises(PolicyError):
        load(profile(home, folder=bad))


@pytest.mark.parametrize("bad", ["~/.SSH", "~/library", "/System/Volumes/Data", "/System/Volumes/Data~/.ssh"])
def test_refuses_protected_folders_under_another_spelling(home, bad):
    """The disk ignores case, and /System/Volumes/Data is a second door to the same files."""
    bad = bad.replace("~", str(home))
    if not Path(bad).is_dir():
        pytest.skip("no such spelling on this disk")
    with pytest.raises(PolicyError):
        load(profile(home, folder=bad))


@pytest.mark.parametrize("bad", ["~/profiles/share-1", "~/profiles", "~/profiles/share-1/inner"])
def test_refuses_the_profile_home(home, bad):
    p = profile(home, folder=bad)
    (p / "inner").mkdir()
    with pytest.raises(PolicyError):
        load(p)


def test_refuses_a_link_to_a_protected_folder(home):
    (home / "innocent").symlink_to(home / ".ssh")
    with pytest.raises(PolicyError):
        load(profile(home, folder="~/innocent"))


def test_the_real_account_home_is_protected_whatever_home_says(home):
    import pwd

    with pytest.raises(PolicyError):
        load(profile(home, folder=pwd.getpwuid(os.getuid()).pw_dir))


def test_missing_or_broken_policy_is_an_error(home):
    for text in (None, "", "{", "[]", '{"folder": "x"}', "[" * 200_000):
        with pytest.raises(PolicyError):
            load(profile(home, raw=text))


def test_missing_profile_home_is_an_error(home):
    with pytest.raises(PolicyError):
        load(home / "nowhere")


@pytest.mark.parametrize("fields", [
    {"shareId": "short"}, {"shareId": "ABCD1234"}, {"shareId": "a" * 33}, {"shareId": "abcd1234\n"}, {"shareId": 12345678},
    {"write": 1}, {"write": "true"}, {"write": None},
    {"folder": None}, {"folder": ""}, {"folder": "real"}, {"folder": "~/real"}, {"folder": "/nul\0byte"},
])
def test_bad_fields_are_an_error(home, fields, monkeypatch):
    monkeypatch.chdir(home)  # so that a relative "real" does exist
    good = {"shareId": SHARE, "folder": str(home / "real"), "write": True}
    with pytest.raises(PolicyError):
        load(profile(home, raw=json.dumps({**good, **fields})))


def test_folder_must_be_an_existing_directory(home):
    (home / "file").write_text("x")
    for bad in ("~/nowhere", "~/file"):
        with pytest.raises(PolicyError):
            load(profile(home, folder=bad))


def test_folder_is_resolved(home):
    assert load(profile(home, folder=home / "link")).folder == (home / "real").resolve()


def test_temp_folder_that_is_a_link_is_refused(home):
    p = profile(home)
    (p / "jail-tmp").symlink_to(home / ".ssh")
    with pytest.raises(PolicyError):
        load(p)
