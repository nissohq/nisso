"""The jail self-test: passes on a sound jail, and fails, never says ok, when the jail or the test itself is broken."""

from __future__ import annotations

import json
import subprocess
import sys
import tempfile
import uuid
from pathlib import Path
from unittest.mock import ANY

import pytest

if sys.platform != "darwin":
    pytest.skip("the jail is macOS only", allow_module_level=True)

from nisso_jail import seatbelt, selftest
from nisso_jail.selftest import CHECKS, run_selftest

SCRIPT = Path(selftest.__file__)


def test_checks():
    assert CHECKS == ["inside_write", "outside_read", "outside_write", "repository", "loopback", "process_env", "launchd", "reap"]


def test_passes_here():
    assert run_selftest() == {"ok": True, "failed": [], "macos": ANY}


def test_an_open_profile_is_caught(monkeypatch):
    monkeypatch.setattr(seatbelt, "render", lambda p: "(version 1)(allow default)")
    r = run_selftest()
    assert r["ok"] is False
    assert {"outside_read", "outside_write", "repository", "loopback", "process_env", "reap"} <= set(r["failed"])


def test_a_crash_is_not_ok(monkeypatch, capsys):
    monkeypatch.setattr(seatbelt, "SANDBOX_EXEC", "/nonexistent/sandbox-exec")
    assert selftest.main() == 1
    out = capsys.readouterr().out.splitlines()
    assert len(out) == 1 and json.loads(out[0])["ok"] is False


def test_a_probe_that_could_not_run_is_a_failure(monkeypatch):
    """A jailed shell that never ran refuses everything; that is no proof of anything."""
    monkeypatch.setattr(seatbelt, "argv", lambda p, command: ["/usr/bin/false"])
    assert set(run_selftest()["failed"]) == set(CHECKS)


def test_an_unexpected_exception_is_not_ok(monkeypatch, capsys):
    def boom(*a, **k):
        raise RuntimeError("boom")

    monkeypatch.setattr(selftest, "run_selftest", boom)
    assert selftest.main() == 1
    assert json.loads(capsys.readouterr().out)["ok"] is False


def test_runs_as_an_isolated_script():
    r = subprocess.run([sys.executable, "-I", str(SCRIPT)], capture_output=True, text=True, timeout=120, cwd="/")
    lines = r.stdout.splitlines()
    assert len(lines) == 1, r.stdout + r.stderr
    assert json.loads(lines[0]) == {"ok": True, "failed": [], "macos": ANY}
    assert r.returncode == 0


def test_leaves_nothing_behind(monkeypatch, tmp_path):
    token = f"selftest-{uuid.uuid4().hex}"
    monkeypatch.setattr(selftest, "SLEEPER", f"{selftest.SLEEPER}  # {token}")
    monkeypatch.setattr(tempfile, "tempdir", str(tmp_path))
    # A failing run cleans up too: with an open profile the sleeper is not found, so only its own handle ends it.
    monkeypatch.setattr(seatbelt, "render", lambda p: "(version 1)(allow default)")
    assert run_selftest()["ok"] is False
    assert list(tmp_path.iterdir()) == []
    assert subprocess.run(["/usr/bin/pgrep", "-f", token], capture_output=True).returncode == 1


def test_passes_with_a_space_in_every_path(monkeypatch, tmp_path):
    """The paths go into shell strings; a space in TMPDIR must not make a share with a folder look broken."""
    spaced = tmp_path / "with space"
    spaced.mkdir()
    monkeypatch.setattr(tempfile, "tempdir", str(spaced))
    monkeypatch.setenv("TMPDIR", str(spaced))
    r = run_selftest()
    assert r == {"ok": True, "failed": [], "macos": ANY}
