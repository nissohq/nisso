"""Drops this process's inherited ports to launchd and the crash reporter, then becomes the given command.

Seatbelt does not check a message sent to a port the process already holds, and every process inherits one
to launchd. Through it a jailed command could switch the user's services on and off, for good. Once dropped,
the ports are gone for the command and everything it starts; only launchd could hand out a new one.

Run as a script, by the engine's Python, before sandbox-exec. Imports nothing of Nisso's.
"""

from __future__ import annotations

import ctypes
import os
import sys

# From <mach/task_special_ports.h> and <mach/exception_types.h>.
TASK_BOOTSTRAP_PORT = 4
EXC_MASK_ALL = 0x3FFE
EXCEPTION_DEFAULT = 1


def _task(libc: ctypes.CDLL) -> int:
    return ctypes.c_uint.in_dll(libc, "mach_task_self_").value


def _drop_ports() -> None:
    libc = ctypes.CDLL(None)
    task = _task(libc)
    left = ctypes.c_uint(0)
    results = {
        "bootstrap port": libc.task_set_special_port(task, TASK_BOOTSTRAP_PORT, 0),
        # libxpc keeps a second copy of the bootstrap port here.
        "registered ports": libc.mach_ports_register(task, None, 0),
        "exception ports": libc.task_set_exception_ports(task, EXC_MASK_ALL, 0, EXCEPTION_DEFAULT, 0),
        "bootstrap port check": libc.task_get_special_port(task, TASK_BOOTSTRAP_PORT, ctypes.byref(left)) or left.value,
    }
    for what, result in results.items():
        if result != 0:
            sys.exit(f"nisso_jail: cannot drop the {what} ({result}); the command was not started")


def main(command: list[str]) -> None:
    _drop_ports()
    os.execv(command[0], command)


if __name__ == "__main__":
    main(sys.argv[1:])
