"""Finds and kills every process of a share, also one that has left its process group and session.

The jail is the marker: a process is born into its parent's jail and cannot leave it. Every share's profile has one
rule of its own (seatbelt.marker), and macOS tells whether a process's profile allows that. This runs unjailed, as the
owner, and sends SIGKILL: where it cannot be sure, it raises RuntimeError.

A command that is only just starting is not in the jail yet, so it is not found. Stop the starting of new ones first.
"""

from __future__ import annotations

import contextlib
import ctypes
import errno
import os
import secrets
import signal
import time

from .policy import SHARE_ID
from .seatbelt import MARKER_OPERATION, marker

# From <sys/proc_info.h>.
_PROC_UID_ONLY = 4
_PROC_PIDTBSDINFO = 3
_BSDINFO_SIZE = 136
_SANDBOX_FILTER_PREFERENCE_DOMAIN = 6  # <sandbox/private.h>: the kind of the argument that follows


class _Api:
    """The system calls. sandbox_check is private to Apple: undocumented, and it may change with any macOS."""

    def __init__(self):
        try:
            lib = ctypes.CDLL(None, use_errno=True)
            self._check, self._list, self._info = lib.sandbox_check, lib.proc_listpids, lib.proc_pidinfo
            # Without it, every "no" goes to the system log as a violation by the process asked about.
            self._no_report = ctypes.c_int.in_dll(lib, "SANDBOX_CHECK_NO_REPORT").value
        except (AttributeError, OSError, ValueError) as e:
            raise RuntimeError("this macOS has no way to find a share's processes") from e
        # The arguments after these three are variadic, which are passed in another way on Apple's processors.
        self._check.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int]
        self._list.argtypes = [ctypes.c_uint32, ctypes.c_uint32, ctypes.c_void_p, ctypes.c_int]
        self._info.argtypes = [ctypes.c_int, ctypes.c_int, ctypes.c_uint64, ctypes.c_void_p, ctypes.c_int]

    def check(self, pid: int, domain: str | None = None) -> int:
        """0: not in a sandbox, or, with a domain, its sandbox allows that. 1: the opposite, or no such process."""
        if domain is None:
            return self._check(pid, None, 0)
        kind = _SANDBOX_FILTER_PREFERENCE_DOMAIN | self._no_report
        return self._check(pid, MARKER_OPERATION.encode(), kind, ctypes.c_char_p(domain.encode()))

    def pids(self) -> list[int]:
        """This user's processes, the newest first."""
        room = 4096
        while True:
            buffer = (ctypes.c_int * room)()
            size = self._list(_PROC_UID_ONLY, os.getuid(), buffer, ctypes.sizeof(buffer))
            if size < ctypes.sizeof(buffer):
                return list(buffer[: max(size, 0) // ctypes.sizeof(ctypes.c_int)])
            room *= 2

    def ended(self, pid: int) -> bool:
        """A process that ended and has not been waited for counts."""
        info = ctypes.create_string_buffer(_BSDINFO_SIZE)
        return self._info(pid, _PROC_PIDTBSDINFO, 0, info, len(info)) <= 0 and ctypes.get_errno() == errno.ESRCH


def _ask(api: _Api, pid: int, domain: str | None = None) -> bool:
    answer = api.check(pid, domain)
    if answer not in (0, 1):
        raise RuntimeError("macOS did not say whether a process is in a share's jail")
    return answer == 1


def _is_jailed(api: _Api, pid: int, share_id: str) -> bool:
    if pid <= 1 or pid == os.getpid():
        return False
    if not _ask(api, pid):
        return False
    # Other programs have sandboxes too, and some allow all domains, or many. Ours allows only its own; no share
    # can have this one, because a share id has no capital letters.
    if not _ask(api, pid, marker(f"OTHER{secrets.token_hex(8)}")):
        return False
    # The share's own question comes last: "no such process" answers 1 as well, so a process that ended between the
    # questions must not look like an answer of ours.
    return not _ask(api, pid, marker(share_id))


def _scan(share_id: str, kill: bool = False) -> tuple[list[int], set[int]]:
    """The share's processes, and those of the list that ended before they could be looked at."""
    if not SHARE_ID.fullmatch(share_id):
        raise ValueError("bad share id")
    api, me = _Api(), os.getpid()
    # What is known about this process must come out right: an API that no longer works may well answer "no" to
    # everything, which would look like a share with no processes.
    if _ask(api, me) or _ask(api, me, marker(share_id)):
        raise RuntimeError("macOS does not tell sandboxed processes apart, or this one is sandboxed itself")
    pids = api.pids()
    if me not in pids:
        raise RuntimeError("macOS did not list this user's processes")
    jailed, ended = [], set()
    for pid in pids:
        if _is_jailed(api, pid, share_id):
            if kill:
                _kill(pid)
            jailed.append(pid)
        elif api.ended(pid):
            ended.add(pid)
    return jailed, ended


def _kill(pid: int) -> None:
    """Only straight after _is_jailed: the list is too old, the pid may have passed to another program since.

    Between that look and the kill there is still a gap, of some microseconds. If the process ends in it, is waited
    for, and its number is given out again at once, the wrong program dies. macOS has no kill that names a process
    by more than its number. It hands numbers out in order, so one comes round again only after tens of thousands
    of new processes.
    """
    # A process that cannot be signalled is not the end of the pass: it shows up as left over.
    with contextlib.suppress(ProcessLookupError, PermissionError):
        os.kill(pid, signal.SIGKILL)


def jailed_pids(share_id: str) -> list[int]:
    return _scan(share_id)[0]


def kill_all(share_id: str, timeout: float = 5.0) -> list[int]:
    """Kills the share's processes until there are none. Returns the pids still alive when the time is up."""
    end = time.monotonic() + timeout
    clean, ended_before = 0, set()
    while True:
        # Each is killed as soon as it is found: one that forks and ends at once is gone by the end of the list.
        jailed, ended = _scan(share_id, kill=True)
        # One that ended after the list was made may have left a child that is not on it. The next list has the
        # child: only one that had ended already when its own list was made tells nothing new.
        clean = clean + 1 if not jailed and ended <= ended_before else 0
        ended_before = ended
        if clean == 2:
            return []
        if time.monotonic() >= end:
            if left := jailed_pids(share_id):
                return left
            raise RuntimeError("could not make sure that all of the share's processes have ended")
