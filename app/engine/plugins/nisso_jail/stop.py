"""Ends every process of a share. Run as `python -I -B stop.py <share id>`: prints {"stopped": true} and exits 0 only
when none is left, 2 for a bad id. First see to it that the engine starts no new one, with the share's rules.

reap.py finds what is in the share's jail. A command that is only just starting is not in it yet. It is known by its
arguments: the share's own rule, and either this plugin's launcher or a sandbox-exec that gets that rule.
"""

from __future__ import annotations

import contextlib
import ctypes
import json
import os
import re
import signal
import sys
import time
from pathlib import Path

# Run as a script, this file's folder is the plugin; the package is one up.
if __package__ in (None, ""):
    sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from nisso_jail import reap, seatbelt  # noqa: E402

_SHARE_ID = re.compile(r"[0-9a-f]{16}")
_CTL_KERN, _KERN_PROCARGS2 = 1, 49  # <sys/sysctl.h>
# Between two looks: time for a command that has just become sandbox-exec to get into the jail.
_PAUSE = 0.1


def _args(pid: int) -> list[str]:
    """A process's arguments; [] when they cannot be read, as for one that has ended or is another user's."""
    buffer = ctypes.create_string_buffer(1 << 20)  # kern.argmax
    size = ctypes.c_size_t(len(buffer))
    mib = (ctypes.c_int * 3)(_CTL_KERN, _KERN_PROCARGS2, pid)
    if ctypes.CDLL(None).sysctl(mib, 3, buffer, ctypes.byref(size), None, 0) != 0 or size.value < 4:
        return []
    raw = ctypes.string_at(buffer, size.value)
    count = int.from_bytes(raw[:4], sys.byteorder)
    # The program's path and some zeroes come first, then the arguments, then the environment.
    _, _, rest = raw[4:].partition(b"\0")
    return [os.fsdecode(a) for a in rest.lstrip(b"\0").split(b"\0")[:count]]


def _is_launcher(args: list[str], share_id: str) -> bool:
    rule = seatbelt._rule(seatbelt.MARKER_OPERATION, "preference-domain", [seatbelt.marker(share_id)])
    has_rule = [rule in a.split("\n") for a in args]
    if str(seatbelt._LAUNCHER) in args:
        return any(has_rule)
    # What the launcher becomes: sandbox-exec -p <the profile> ...
    sandbox = [seatbelt.SANDBOX_EXEC, "-p"]
    return any(has_rule[i + 2] and args[i : i + 2] == sandbox for i in range(len(args) - 2))


def _kill_launchers(share_id: str) -> bool:
    """Whether there was one."""
    me = os.getpid()
    if not _args(me):
        raise RuntimeError("macOS did not say what this process was started with")
    found = False
    for pid in reap._Api().pids():
        # Killed straight after the look, as in reap: the list is too old.
        if pid > 1 and pid != me and _is_launcher(_args(pid), share_id):
            found = True
            with contextlib.suppress(ProcessLookupError, PermissionError):
                os.kill(pid, signal.SIGKILL)
    return found


def stop(share_id: str, timeout: float = 5.0) -> bool:
    """True once two looks in a row found nothing. Raises when that cannot be told."""
    end = time.monotonic() + timeout
    clean = 0
    while True:
        found = _kill_launchers(share_id)
        found = bool(reap.jailed_pids(share_id)) or found
        if reap.kill_all(share_id, timeout=max(0.0, end - time.monotonic())):
            return False
        clean = 0 if found else clean + 1
        if clean == 2:
            return True
        if time.monotonic() >= end:
            return False
        time.sleep(_PAUSE)


def main(args: list[str]) -> int:
    code = 2
    if len(args) == 1 and _SHARE_ID.fullmatch(args[0]):
        code = 1
        try:
            code = 0 if stop(args[0]) else 1
        except Exception as e:
            print(f"stop: {type(e).__name__}: {e}", file=sys.stderr)
    print(json.dumps({"stopped": code == 0}), flush=True)
    return code


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
