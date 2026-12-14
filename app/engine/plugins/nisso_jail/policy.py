"""Which folder a shared bot is locked into, read from the share's profile home. Anything doubtful is an error."""

from __future__ import annotations

import fcntl
import json
import os
import pwd
import re
import stat
from dataclasses import dataclass
from pathlib import Path

POLICY_FILE = "nisso-jail.json"
SHARE_ID = re.compile(r"[a-z0-9]{8,32}")
_PROTECTED = (".hermes", ".ssh", "Library")
# From <sys/fcntl.h>; Python has no name for it. Like F_GETPATH, but /Users/x comes back as
# /System/Volumes/Data/Users/x, so the two doors to the data volume compare equal.
_F_GETPATH_NOFIRMLINK = 102


class PolicyError(Exception):
    """The policy is missing or unsafe. No command may run."""


@dataclass(frozen=True)
class JailPolicy:
    share_id: str
    folder: Path
    write: bool
    tmp: Path
    skills: Path | None


def _kernel_path(path: Path, how: int) -> Path:
    """The path as the kernel knows it: links followed, letter case as on the disk. Path.resolve() keeps
    the case it was given, so it would let ~/.SSH pass for something other than ~/.ssh."""
    fd = os.open(path, os.O_EVTONLY | os.O_CLOEXEC)  # only a handle: the contents are not opened for reading
    try:
        return Path(os.fsdecode(fcntl.fcntl(fd, how, b"\0" * 1024).rstrip(b"\0")))
    finally:
        os.close(fd)


def _real(path: Path) -> Path:
    return _kernel_path(path, fcntl.F_GETPATH)


def _place(path: Path) -> Path:
    """For comparing only."""
    return _kernel_path(path, _F_GETPATH_NOFIRMLINK)


def _protected() -> tuple[list[Path], list[Path]]:
    """The home folders, and the folders in them that nothing may touch. The account's own home counts
    too, because $HOME may point elsewhere."""
    homes = {Path.home(), Path(pwd.getpwuid(os.getuid()).pw_dir)}
    inner = [h / name for h in homes for name in _PROTECTED]
    return [_place(h) for h in homes], [_place(p) for p in inner if p.exists()]


def _directory(path: Path) -> Path:
    real = _real(path)
    if not real.is_dir():
        raise PolicyError(f"not a folder: {path}")
    return real


def _load(home: Path) -> JailPolicy:
    home = _directory(home)
    data = json.loads((home / POLICY_FILE).read_text(encoding="utf-8"))
    if not isinstance(data, dict):
        raise PolicyError("the policy is not an object")
    share_id, folder, write = data.get("shareId"), data.get("folder"), data.get("write")
    if not isinstance(share_id, str) or not SHARE_ID.fullmatch(share_id):
        raise PolicyError("bad shareId")
    if not isinstance(write, bool):
        raise PolicyError("bad write")
    if not isinstance(folder, str) or not os.path.isabs(folder):
        raise PolicyError("folder is not an absolute path")

    homes, inner = _protected()
    closed = [*inner, _place(home)]
    real = _directory(Path(folder))
    place = _place(real)
    if any(h.is_relative_to(place) for h in homes) or any(
        c.is_relative_to(place) or place.is_relative_to(c) for c in closed
    ):
        raise PolicyError(f"this folder may not be shared: {real}")

    skills = None
    if (home / "skills").exists():
        skills = _directory(home / "skills")
        # Skills may lie inside ~/.hermes, but must not be a link to something that holds secrets.
        if any(p.is_relative_to(_place(skills)) for p in (*homes, *closed)):
            raise PolicyError("the skills folder would open more than skills")

    tmp = home / "jail-tmp"
    tmp.mkdir(mode=0o700, exist_ok=True)
    if not stat.S_ISDIR(tmp.lstat().st_mode):  # a link would move the jail
        raise PolicyError("jail-tmp is not a folder")
    tmp.chmod(0o700)
    return JailPolicy(share_id, real, write, _real(tmp), skills)


def load(home: Path) -> JailPolicy:
    """Reads `<home>/nisso-jail.json`. Raises PolicyError for anything wrong with it."""
    try:
        return _load(Path(home))
    # ValueError covers broken JSON, broken UTF-8 and a NUL in a path.
    except (OSError, ValueError, RecursionError) as e:
        raise PolicyError(f"cannot load the jail policy: {e}") from e
