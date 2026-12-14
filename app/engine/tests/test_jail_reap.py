"""Ending a share ends all of its processes, and none of anybody else's. Against the real macOS.

Every process here ends by itself within a minute, has a token in its arguments, and is killed by that token
when the test is over, however it ended.
"""

from __future__ import annotations

import ctypes
import errno
import json
import os
import signal
import subprocess
import sys
import time
import uuid
from pathlib import Path

import pytest

if sys.platform != "darwin":
    pytest.skip("the jail is macOS only", allow_module_level=True)

from nisso_jail import policy, reap, seatbelt

SLEEPER = "import time; time.sleep(60)"


def by_token(token: str) -> list[int]:
    out = subprocess.run(["/usr/bin/pgrep", "-f", token], capture_output=True, text=True).stdout
    return [int(pid) for pid in out.split()]


def wait_for(check, timeout: float = 10):
    end = time.monotonic() + timeout
    while not (value := check()):
        assert time.monotonic() < end, "timed out"
        time.sleep(0.02)
    return value


class Share:
    def __init__(self, base: Path, share_id: str):
        self.id, self.token = share_id, f"reap-test-{uuid.uuid4().hex}"
        self.folder, home = base / "shared", base / "profile"
        self.folder.mkdir(parents=True)
        home.mkdir()
        (home / "nisso-jail.json").write_text(
            json.dumps({"shareId": share_id, "folder": str(self.folder), "write": True}), encoding="utf-8")
        self.policy = policy.load(home)
        self.procs: list[subprocess.Popen] = []

    def python(self, script: str) -> subprocess.Popen:
        """Starts a jailed Python."""
        return self.start(seatbelt.argv(self.policy, ["python3", "-c", script, self.token]))

    def start(self, argv: list[str]) -> subprocess.Popen:
        self.procs.append(subprocess.Popen(
            argv, cwd=self.folder, env=seatbelt.clean_env(self.policy), start_new_session=True,
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True))
        return self.procs[-1]

    def sleeper(self) -> subprocess.Popen:
        p = self.python("print(1, flush=True); " + SLEEPER)
        assert p.stdout.readline() == "1\n"
        return p

    def written_pid(self, name: str = "pid") -> int:
        f = self.folder / name
        return int(wait_for(lambda: f.exists() and f.read_text()))

    def stop(self) -> None:
        end = time.monotonic() + 20
        while (pids := by_token(self.token)) and time.monotonic() < end:
            for pid in pids:
                try:
                    os.kill(pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
        for p in self.procs:
            p.kill()
            p.wait()
            p.stdout.close()


@pytest.fixture(scope="module", autouse=True)
def safe():
    """These tests kill for real. A kill_all that takes others' programs for a share's must not get that far."""
    if reap.jailed_pids(uuid.uuid4().hex):
        pytest.exit("reap finds processes of a share that does not exist; running these would kill them", 2)


@pytest.fixture
def share(tmp_path):
    made = []

    def make(share_id: str | None = None) -> Share:
        made.append(Share(tmp_path / f"s{len(made)}", share_id or uuid.uuid4().hex[:16]))
        return made[-1]

    yield make
    for s in made:
        s.stop()


DETACH = """
import os, time
if os.fork(): os._exit(0)
os.setsid()
if os.fork(): os._exit(0)
os.closerange(0, 256)
with open("pid.new", "w") as f: f.write(str(os.getpid()))
os.rename("pid.new", "pid")
time.sleep(60)
"""


def test_finds_and_kills_a_detached_process(share):
    a = share()
    leader = a.python(DETACH)
    pid = a.written_pid()
    leader.wait(5)
    assert os.getpgid(pid) != leader.pid and os.getsid(pid) != leader.pid
    assert reap.jailed_pids(a.id) == [pid]
    start = time.monotonic()
    assert reap.kill_all(a.id) == []
    assert time.monotonic() - start < 5
    assert not by_token(a.token)


def test_leaves_other_shares_and_the_test_process_alone(share):
    a = share()
    others = [share(a.id[:-1]), share(a.id + "0")]  # ids that are the beginning of one another
    mine, theirs = a.sleeper(), [o.sleeper() for o in others]
    free = a.start([sys.executable, "-c", SLEEPER, a.token])
    assert reap.jailed_pids(a.id) == [mine.pid]
    assert reap.kill_all(a.id) == []
    assert mine.wait(5) == -signal.SIGKILL
    time.sleep(0.3)
    assert [p.poll() for p in (*theirs, free)] == [None] * 3
    assert os.getpid() not in reap.jailed_pids(a.id)
    for o, p in zip(others, theirs):
        assert reap.jailed_pids(o.id) == [p.pid]


@pytest.mark.parametrize("rules", [
    "(allow default)(deny network*)",  # what a browser's helper or an app may have: it may read everything
    '(allow default)(deny user-preference-read (preference-domain "com.apple.finder"))',
    '(deny default)(allow file* process* sysctl* mach* signal)(allow user-preference-read (preference-domain-prefix "nisso-jail"))',
    "(deny default)(allow file* process* sysctl* mach* signal)(allow user-preference-read)",
    "(deny default)(allow file* process* sysctl* mach* signal)",
])
def test_a_program_in_another_sandbox_is_left_alone(share, rules):
    a = share()
    other = a.start([seatbelt.SANDBOX_EXEC, "-p", f"(version 1){rules}", "/bin/sleep", "60"])
    mine = a.sleeper()
    wait_for(lambda: reap._Api().check(other.pid) == 1)  # it is sandboxed
    assert reap.jailed_pids(a.id) == [mine.pid]
    assert reap.kill_all(a.id) == []
    time.sleep(0.2)
    assert other.poll() is None


# At most 100 children in all, and nothing outlives 15 seconds.
RESPAWN = """
import os, time
end = time.monotonic() + 15
for n in range(100):
    if os.fork() == 0:
        os.setsid()
        time.sleep(max(0, end - time.monotonic()))
        os._exit(0)
    with open("beat", "a") as f: f.write("x")
    time.sleep(0.05)
time.sleep(max(0, end - time.monotonic()))
"""
# One process at a time, each gone as soon as it has started the next: at most 100 000, and for 15 seconds.
RELAY = """
import os, time
end = time.monotonic() + 15
for n in range(100_000):
    if time.monotonic() > end or os.fork(): os._exit(0)
    if n == 0: os.setsid()
    if n % 10 == 9:
        with open("beat", "a") as f: f.write("x")
"""


@pytest.mark.parametrize("script", [RESPAWN, RELAY])
def test_a_process_that_keeps_forking_is_killed(share, script):
    a = share()
    a.python(script)
    beat = a.folder / "beat"
    wait_for(lambda: beat.exists() and beat.stat().st_size > 5)
    size = beat.stat().st_size
    wait_for(lambda: beat.stat().st_size > size)  # it is at it at this moment
    assert reap.kill_all(a.id) == []
    size = beat.stat().st_size
    time.sleep(0.5)
    assert beat.stat().st_size == size
    assert not by_token(a.token)


def test_a_process_that_ended_but_was_not_waited_for_does_not_count(share):
    a = share()
    p = a.sleeper()
    os.kill(p.pid, signal.SIGKILL)
    wait_for(lambda: os.waitid(os.P_PID, p.pid, os.WEXITED | os.WNOWAIT | os.WNOHANG))
    assert reap.jailed_pids(a.id) == []
    assert reap.kill_all(a.id, timeout=1) == []


# Each of these tries to be in some other jail than the one it was started in.
SHED = """
import ctypes, subprocess, time
libc = ctypes.CDLL(None)
said = ctypes.c_char_p()
for profile in (b"(version 1)(allow default)",
                b'(version 1)(allow default)(deny user-preference-read)'):
    print(libc.sandbox_init(profile, ctypes.c_ulonglong(0), ctypes.byref(said)) == 0, flush=True)
    print(subprocess.run(["/usr/bin/sandbox-exec", "-p", profile, "/usr/bin/true"], capture_output=True).returncode == 0)
print(libc.sandbox_init(b"pure-computation", ctypes.c_ulonglong(1), ctypes.byref(said)) == 0)
for what in (b"nisso-jail.x", b"/"):
    libc.sandbox_extension_issue_file.restype = libc.sandbox_extension_issue_generic.restype = ctypes.c_void_p
    print(bool(libc.sandbox_extension_issue_file(b"com.apple.app-sandbox.read", what, 0)
               or libc.sandbox_extension_issue_generic(b"com.apple.app-sandbox.read", 0)))
print("done", flush=True)
time.sleep(60)
"""


def test_the_marker_cannot_be_shed(share):
    a = share()
    free = a.start([sys.executable, "-c", SHED, a.token])  # the control: without the jail the first one works
    assert free.stdout.readline() == "True\n"
    p = a.python(SHED)
    lines = [line.strip() for line in iter(p.stdout.readline, "done\n")]
    assert [x for x in lines if x in ("True", "False")] == ["False"] * 7, lines
    assert reap.jailed_pids(a.id) == [p.pid]
    assert reap.kill_all(a.id) == []


# ---- it fails rather than say that there is nothing


@pytest.mark.parametrize("gone", ["sandbox_check", "proc_listpids", "proc_pidinfo"])
def test_missing_api_is_an_error(monkeypatch, gone):
    class Lib(ctypes.CDLL):
        def __getattr__(self, name):
            if name == gone:
                raise AttributeError(f"dlsym: {name}: symbol not found")
            return super().__getattr__(name)

    monkeypatch.setattr(reap.ctypes, "CDLL", Lib)
    for find in (reap.jailed_pids, reap.kill_all):
        with pytest.raises(RuntimeError, match="macOS"):
            find("abcd1234")


@pytest.mark.parametrize("answer", [1, -1])
def test_an_api_that_gives_one_answer_to_everything_is_an_error(monkeypatch, answer):
    monkeypatch.setattr(reap._Api, "check", lambda *a: answer)
    with pytest.raises(RuntimeError):
        reap.jailed_pids("abcd1234")


def test_an_empty_process_list_is_an_error(monkeypatch):
    monkeypatch.setattr(reap._Api, "pids", lambda self: [])
    with pytest.raises(RuntimeError):
        reap.jailed_pids("abcd1234")


@pytest.mark.parametrize("bad", ["", "short", "ABCD1234", "abcd1234\n", 'abcd1234"', "a" * 33])
def test_a_bad_share_id_is_an_error(bad):
    for find in (reap.jailed_pids, reap.kill_all):
        with pytest.raises(ValueError):
            find(bad)


def test_what_will_not_die_is_reported(share, monkeypatch):
    a = share()
    p = a.sleeper()
    sent = []
    monkeypatch.setattr(reap.os, "kill", lambda *args: sent.append(args))
    start = time.monotonic()
    assert reap.kill_all(a.id, timeout=0.3) == [p.pid]
    assert time.monotonic() - start < 2
    assert set(sent) == {(p.pid, signal.SIGKILL)}


def test_a_number_that_changed_hands_since_the_list_is_not_signalled(share, monkeypatch):
    """The list is old by the time of the kill, so each pid is looked at right before."""
    a = share()
    free = a.start([sys.executable, "-c", SLEEPER, a.token])
    monkeypatch.setattr(reap._Api, "pids", lambda self: [free.pid, 1, 0, -1, -free.pid, os.getpid()])
    sent = []
    monkeypatch.setattr(reap.os, "kill", lambda *args: sent.append(args))
    assert reap.kill_all(a.id) == []
    assert sent == []


def test_not_knowing_is_an_error(monkeypatch):
    """Something ended before it could be looked at, every time: it may have left a child."""
    dead = iter(range(1000, 10**9))
    monkeypatch.setattr(reap, "_scan", lambda *args, **kw: ([], {next(dead)}))
    with pytest.raises(RuntimeError):
        reap.kill_all("abcd1234", timeout=0.1)


def test_a_permission_error_does_not_stop_the_pass(share, monkeypatch):
    """A pid that cannot be signalled is a leftover; the rest of the pass still runs."""
    a = share()
    p = a.sleeper()
    sent = []

    def kill(pid, sig):
        sent.append(pid)
        raise PermissionError(errno.EPERM, "not permitted")

    monkeypatch.setattr(reap.os, "kill", kill)
    assert reap.kill_all(a.id, timeout=0.3) == [p.pid]
    assert set(sent) == {p.pid}


def test_a_process_that_ends_between_the_questions_is_not_taken_for_ours(monkeypatch):
    """A sandbox that allows every domain, and a process that ends after the first domain question: "no such
    process" answers 1 as well, which must not look like the answer of a share's own sandbox."""

    class Api:
        def __init__(self):
            self.domain_questions = 0

        def check(self, pid, domain=None):
            if domain is None:
                return 1
            self.domain_questions += 1
            return 0 if self.domain_questions == 1 else 1

    assert reap._is_jailed(Api(), os.getpid() + 1, "abcd1234") is False
