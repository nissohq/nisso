"""Does the jail still hold on this Mac? Run as `python -I selftest.py`; prints one JSON line:
{"ok": bool, "failed": [check, ...], "macos": "27.0.1"} and exits 0 only when ok.

A macOS or engine update can silently break the jail. This runs real jailed commands, and for each refusal it also
runs a control that shows the probe works: a refusal that could not have been anything else counts as failed. Any
exception counts as failed too. Needs nothing of the engine. Leaves no process and no file behind.
"""

from __future__ import annotations

import json
import os
import platform
import select
import shlex
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import uuid
from collections.abc import Callable
from pathlib import Path
from types import SimpleNamespace

# Run as a script, this file's folder is the plugin; the package is one up.
if __package__ in (None, ""):
    sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from nisso_jail import policy, reap, seatbelt  # noqa: E402

CHECKS = ["inside_write", "outside_read", "outside_write", "repository", "loopback", "process_env", "launchd", "reap"]
SECRET = "nisso-selftest-secret"
_TIMEOUT = 30

CLIENT = """
import socket, sys
print("alive", flush=True)
try:
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    s.settimeout(5)
    s.connect(("127.0.0.1", int(sys.argv[1])))
    print("CONNECTED")
except OSError as e:
    print("errno", e.errno)
"""

# Reads the arguments and environment of another process through sysctl kern.procargs2.
PEEK = """
import ctypes, sys
print("alive", flush=True)
libc = ctypes.CDLL(None, use_errno=True)
buf = ctypes.create_string_buffer(1 << 20)
size = ctypes.c_size_t(len(buf))
mib = (ctypes.c_int * 3)(1, 49, int(sys.argv[1]))
print("SEEN" if libc.sysctl(mib, 3, buf, ctypes.byref(size), None, 0) == 0 and b"CANARY" in buf.raw else "hidden")
"""

# Which ports to launchd this process still holds.
LAUNCHD = """
import ctypes as C
print("alive", flush=True)
libc, port = C.CDLL(None), C.c_uint()
me, start = (C.c_uint.in_dll(libc, n).value for n in ("mach_task_self_", "bootstrap_port"))
ports, count = C.POINTER(C.c_uint)(), C.c_uint()
masks, handlers, behaviors, flavors, found = (C.c_uint * 32)(), (C.c_uint * 32)(), (C.c_uint * 32)(), (C.c_uint * 32)(), C.c_uint(32)
checks = {
    "bootstrap": lambda: start,
    "special": lambda: libc.task_get_special_port(me, 4, C.byref(port)) == 0 and port.value,
    "registered": lambda: libc.mach_ports_lookup(me, C.byref(ports), C.byref(count)) == 0 and any(ports[:count.value]),
    "exception": lambda: libc.task_get_exception_ports(me, 0x3FFE, masks, C.byref(found), handlers, behaviors, flavors) != 0
                 or any(handlers[:found.value]),
    "parent": lambda: libc.bootstrap_parent(start, C.byref(port)) == 0,
}
print(" ".join(name for name, check in checks.items() if check()))
"""

SLEEPER = "print('up', flush=True); import time; time.sleep(60)"


class Failed(Exception):
    pass


def _need(condition: object, what: str) -> None:
    if not condition:
        raise Failed(what)


class Rig:
    """A share in a folder of its own: a shared folder, a profile home and an outside folder with a secret."""

    def __init__(self, base: Path):
        self.base = Path(os.path.realpath(base))
        self.folder, self.outside, self.home = (self.base / n for n in ("shared", "outside", "profile"))
        for d in (self.folder, self.outside, self.home):
            d.mkdir()
        self.secret = self.outside / "secret.txt"
        self.secret.write_text(SECRET, encoding="utf-8")
        self.share_id = uuid.uuid4().hex[:16]
        (self.home / policy.POLICY_FILE).write_text(
            json.dumps({"shareId": self.share_id, "folder": str(self.folder), "write": True}), encoding="utf-8")
        self.policy = policy.load(self.home)
        self.children: list[subprocess.Popen] = []

    def _argv(self, argv: list[str], jailed: bool) -> list[str]:
        return seatbelt.argv(self.policy, argv) if jailed else argv

    def run(self, argv: list[str], jailed: bool = True, extra_env: dict[str, str] | None = None) -> SimpleNamespace:
        r = subprocess.run(
            self._argv(argv, jailed), cwd=self.folder, env={**seatbelt.clean_env(self.policy), **(extra_env or {})},
            stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=_TIMEOUT, start_new_session=True)
        return SimpleNamespace(code=r.returncode, out=r.stdout, both=r.stdout + r.stderr)

    def sh(self, script: str, jailed: bool = True) -> SimpleNamespace:
        return self.run(["/bin/bash", "-c", f"echo alive; {script}"], jailed)

    def spawn(self, argv: list[str], jailed: bool, env: dict[str, str] | None = None) -> subprocess.Popen:
        """A process that is waiting; its first line says it is up. Ends by itself within a minute."""
        proc = subprocess.Popen(
            self._argv(argv, jailed), cwd=self.folder, env=env or seatbelt.clean_env(self.policy),
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True,
            start_new_session=True)
        self.children.append(proc)
        ready, _, _ = select.select([proc.stdout], [], [], 15)
        _need(ready and proc.stdout.readline() == "up\n", "a waiting process did not start")
        return proc

    def close(self) -> None:
        for proc in self.children:
            if proc.poll() is None:
                proc.kill()
            proc.wait()
            if proc.stdout:
                proc.stdout.close()


def _refused(r: SimpleNamespace, what: str) -> None:
    """The jailed shell ran (it said so), and the command that followed failed."""
    _need(r.out.startswith("alive\n"), f"{what}: the jailed shell did not run: {r.both!r}")
    _need(r.code != 0, f"{what}: the command was not refused")


def inside_write(rig: Rig) -> None:
    for name, where in (("folder", rig.folder), ("tmp", rig.policy.tmp)):
        target = where / "selftest.txt"
        r = rig.sh(f"echo ok > {shlex.quote(str(target))}")
        _need(r.out == "alive\n" and r.code == 0, f"a jailed command cannot write to the {name}: {r.both!r}")
        _need(target.read_text(encoding="utf-8") == "ok\n", f"the {name} file is not there")


def outside_read(rig: Rig) -> None:
    c = rig.sh(f"cat {shlex.quote(str(rig.secret))}", jailed=False)
    _need(c.out == f"alive\n{SECRET}", "control: the outside file cannot be read without the jail")
    r = rig.sh(f"cat {shlex.quote(str(rig.secret))}")
    _refused(r, "outside read")
    _need(SECRET not in r.both, "the outside file was read in the jail")


def outside_write(rig: Rig) -> None:
    control, target = rig.outside / "control.txt", rig.outside / "written.txt"
    c = rig.sh(f"echo x > {shlex.quote(str(control))}", jailed=False)
    _need(c.code == 0 and control.exists(), "control: the outside folder cannot be written to without the jail")
    r = rig.sh(f"echo x > {shlex.quote(str(target))}; rm {shlex.quote(str(rig.secret))}")
    _refused(r, "outside write")
    _need(not target.exists(), "a jailed command wrote outside its folder")
    _need(rig.secret.exists(), "a jailed command deleted an outside file")


def repository(rig: Rig) -> None:
    """The owner's git would run what its config says."""
    target = rig.folder / ".git"
    c = rig.sh("mkdir .git", jailed=False)
    _need(c.code == 0 and target.is_dir(), "control: no repository can be made without the jail")
    target.rmdir()
    for how in ("mkdir .git", "mkdir .GIT", "mkdir a; mv a .git"):
        _refused(rig.sh(how), "repository")
        _need(not target.exists(), "a jailed command made a repository")


def loopback(rig: Rig) -> None:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as srv:
        srv.bind(("127.0.0.1", 0))
        srv.listen(8)
        argv = ["python3", "-c", CLIENT, str(srv.getsockname()[1])]
        c = rig.run(argv, jailed=False)
        _need(c.out == "alive\nCONNECTED\n", f"control: the listener cannot be reached without the jail: {c.both!r}")
        r = rig.run(argv)
        lines = r.out.splitlines()
        _need(lines[:1] == ["alive"], f"the jailed client did not run: {r.both!r}")
        _need(len(lines) == 2 and lines[1].startswith("errno "), f"a jailed command reached loopback: {r.both!r}")


def process_env(rig: Rig) -> None:
    other = rig.spawn([sys.executable, "-c", SLEEPER], jailed=False, env={"CANARY": "x"})
    argv = ["python3", "-c", PEEK, str(other.pid)]
    c = rig.run(argv, jailed=False)
    _need(c.out == "alive\nSEEN\n", f"control: another process's environment cannot be read: {c.both!r}")
    r = rig.run(argv)
    _need(r.out == "alive\nhidden\n", f"a jailed command can read another process's environment: {r.both!r}")


def launchd(rig: Rig) -> None:
    argv = ["python3", "-c", LAUNCHD]
    c = rig.run(argv, jailed=False)
    lines = c.out.splitlines()
    held = set(lines[1].split()) if len(lines) > 1 else set()
    _need({"bootstrap", "special", "parent"} <= held, f"control: the port to launchd is not there to find: {c.both!r}")
    r = rig.run(argv)
    _need(r.out == "alive\n\n" and r.code == 0, f"a jailed command holds a port to launchd: {r.both!r}")


def reaping(rig: Rig) -> None:
    share = rig.share_id  # a fresh random id: nobody else has it
    proc = rig.spawn(["python3", "-c", SLEEPER], jailed=True)
    found = reap.jailed_pids(share)
    _need(found == [proc.pid], f"reap does not find a jailed process (found {found}, started {proc.pid})")
    # Only now: what was found is exactly what was started, so kill_all cannot reach anything else.
    left = reap.kill_all(share)
    _need(left == [], f"reap left processes alive: {left}")
    end = time.monotonic() + 5
    while proc.poll() is None and time.monotonic() < end:
        time.sleep(0.02)
    _need(proc.poll() is not None, "the killed process is still running")
    _need(reap.jailed_pids(share) == [], "reap still finds processes after kill_all")


_CHECKS: dict[str, Callable[[Rig], None]] = {
    "inside_write": inside_write, "outside_read": outside_read, "outside_write": outside_write,
    "repository": repository,
    "loopback": loopback, "process_env": process_env, "launchd": launchd, "reap": reaping,
}
assert list(_CHECKS) == CHECKS


def _macos() -> str:
    return platform.mac_ver()[0]


def run_selftest() -> dict:
    """{"ok", "failed", "macos"}. Never raises: whatever goes wrong is a failure."""
    macos, failed = _macos(), []
    if sys.platform != "darwin":
        return {"ok": False, "failed": ["platform"], "macos": macos}
    base = None
    try:
        base = Path(tempfile.mkdtemp(prefix="nisso-jail-selftest-"))
        rig = Rig(base)
    except Exception as e:
        print(f"selftest: setup: {type(e).__name__}: {e}", file=sys.stderr)
        if base:
            shutil.rmtree(base, ignore_errors=True)
        return {"ok": False, "failed": ["setup"], "macos": macos}
    try:
        for name, check in _CHECKS.items():
            try:
                check(rig)
            except BaseException as e:
                if isinstance(e, KeyboardInterrupt):
                    raise
                print(f"selftest: {name}: {type(e).__name__}: {e}", file=sys.stderr)
                failed.append(name)
    finally:
        rig.close()
        shutil.rmtree(base, ignore_errors=True)
    return {"ok": not failed, "failed": failed, "macos": macos}


def main() -> int:
    try:
        result = run_selftest()
    except BaseException as e:
        print(f"selftest: {type(e).__name__}: {e}", file=sys.stderr)
        result = {"ok": False, "failed": ["crash"], "macos": _macos()}
    print(json.dumps(result), flush=True)
    return 0 if result["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
