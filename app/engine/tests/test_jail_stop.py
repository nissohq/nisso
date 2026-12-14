"""The app ends a share's processes with stop.py. Against the real macOS, with processes of these tests only: every id
is fresh, every process ends by itself within a minute."""

from __future__ import annotations

import json
import signal
import subprocess
import sys
import time
import uuid
from pathlib import Path

import pytest

if sys.platform != "darwin":
    pytest.skip("the jail is macOS only", allow_module_level=True)

from nisso_jail import reap, seatbelt, stop
from test_jail_reap import DETACH, SLEEPER, by_token, safe, share  # noqa: F401  (fixtures)

SCRIPT = Path(stop.__file__)
LAUNCHER = str(SCRIPT.with_name("launcher.py"))


def run_stop(*args: str) -> subprocess.CompletedProcess:
    return subprocess.run([sys.executable, "-I", "-B", str(SCRIPT), *args], capture_output=True, text=True, timeout=20)


def starting(s, *args: str) -> subprocess.Popen:
    """Stands for a launcher that is not in the jail yet: the same kind of arguments, but it goes nowhere."""
    p = s.start([sys.executable, "-c", "print(1, flush=True); " + SLEEPER, *args, s.token])
    assert p.stdout.readline() == "1\n"
    return p


def test_ends_a_detached_process_and_a_launcher(share):  # noqa: F811
    a, other = share(), share()
    leader = a.python(DETACH)
    pid = a.written_pid()
    leader.wait(5)
    launcher = starting(a, LAUNCHER, seatbelt.render(a.policy))
    theirs = [
        other.sleeper(),
        starting(other, LAUNCHER, seatbelt.render(other.policy)),
        starting(a, LAUNCHER),  # one of the two is not enough
        starting(a, seatbelt.render(a.policy)),
        starting(a, "/elsewhere/launcher.py", seatbelt.render(a.policy)),
        starting(a, f"see {LAUNCHER}", seatbelt.render(a.policy)),
        starting(a, LAUNCHER, seatbelt.marker(a.id)),  # the marker's name, but not the jail's rule
    ]
    assert reap.jailed_pids(a.id) == [pid]
    start = time.monotonic()
    r = run_stop(a.id)
    assert time.monotonic() - start < 6
    assert (r.returncode, r.stdout) == (0, '{"stopped": true}\n'), r.stderr
    assert launcher.wait(5) == -signal.SIGKILL
    assert reap.jailed_pids(a.id) == []
    assert [p.poll() for p in theirs] == [None] * len(theirs)


def test_ends_a_sandbox_that_is_not_in_the_jail_yet(share):  # noqa: F811
    """The launcher has become sandbox-exec, which has not put its jail on."""
    a, other = share(), share()
    sandbox = "/usr/bin/sandbox-exec"

    ours = starting(a, sandbox, "-p", seatbelt.render(a.policy))
    theirs = [
        starting(other, sandbox, "-p", seatbelt.render(other.policy)),
        starting(a, sandbox, "-f", seatbelt.render(a.policy)),
        starting(a, "-p", seatbelt.render(a.policy)),
        starting(a, sandbox, "-p", seatbelt.marker(a.id)),
        starting(a, f"see {sandbox}", "-p", seatbelt.render(a.policy)),
    ]
    r = run_stop(a.id)
    assert (r.returncode, r.stdout) == (0, '{"stopped": true}\n'), r.stderr
    assert ours.wait(5) == -signal.SIGKILL
    assert [p.poll() for p in theirs] == [None] * len(theirs)


def test_nothing_to_end(share):  # noqa: F811
    r = run_stop(uuid.uuid4().hex[:16])
    assert (r.returncode, json.loads(r.stdout)) == (0, {"stopped": True}), r.stderr


@pytest.mark.parametrize("args", [[], [""], ["short"], ["A" * 16], ["0123456789abcde"], ["0123456789abcdef\n"], ["g" * 16], ["0123456789abcdef", "x"]])
def test_an_invalid_id_kills_nothing(args, monkeypatch, capsys):
    monkeypatch.setattr(stop, "stop", lambda *_: pytest.fail("tried to kill"))
    assert stop.main(args) == 2
    assert json.loads(capsys.readouterr().out) == {"stopped": False}


def test_the_script_refuses_an_invalid_id():
    r = run_stop("nope")
    assert (r.returncode, json.loads(r.stdout)) == (2, {"stopped": False})


def test_what_is_left_is_reported(monkeypatch, capsys):
    monkeypatch.setattr(stop.reap, "jailed_pids", lambda _id: [])
    monkeypatch.setattr(stop.reap, "kill_all", lambda _id, timeout: [1])
    assert stop.main([uuid.uuid4().hex[:16]]) == 1
    assert json.loads(capsys.readouterr().out) == {"stopped": False}


def test_not_knowing_is_not_stopped(monkeypatch, capsys):
    def broken(*_args, **_kw):
        raise RuntimeError("macOS does not say")

    monkeypatch.setattr(stop.reap, "jailed_pids", broken)
    assert stop.main([uuid.uuid4().hex[:16]]) == 1
    assert json.loads(capsys.readouterr().out) == {"stopped": False}


def test_one_that_keeps_coming_is_given_up_on(monkeypatch):
    monkeypatch.setattr(stop.reap, "jailed_pids", lambda _id: [1])
    monkeypatch.setattr(stop.reap, "kill_all", lambda _id, timeout: [])
    start = time.monotonic()
    assert stop.stop(uuid.uuid4().hex[:16], timeout=0.3) is False
    assert time.monotonic() - start < 2


def test_unreadable_arguments_are_an_error(monkeypatch):
    monkeypatch.setattr(stop, "_args", lambda _pid: [])
    with pytest.raises(RuntimeError):
        stop.stop(uuid.uuid4().hex[:16])


def test_two_clean_looks_are_needed(monkeypatch):
    looks = iter([[1], [], [1], [], []])
    monkeypatch.setattr(stop.reap, "jailed_pids", lambda _id: next(looks))
    monkeypatch.setattr(stop.reap, "kill_all", lambda _id, timeout: [])
    assert stop.stop(uuid.uuid4().hex[:16]) is True
    assert list(looks) == []
