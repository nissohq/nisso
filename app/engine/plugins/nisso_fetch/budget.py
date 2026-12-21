"""Daily page count for the free tier (one small JSON file in the engine home)."""
from __future__ import annotations

import fcntl
import json
import os
import tempfile
import threading
from datetime import date
from pathlib import Path

_NAME = "nisso-fetch-budget.json"
_LOCK_NAME = "nisso-fetch-budget.lock"
_LOCK = threading.Lock()


def _load(path: Path, today: str) -> int:
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    except FileNotFoundError:
        return 0
    with os.fdopen(fd, "r", encoding="utf-8") as fh:
        try:
            data = json.load(fh)
            if data.get("day") == today and isinstance(data.get("pages"), int):
                return max(0, data["pages"])
        except (ValueError, AttributeError):
            pass
    return 0


def take(home: Path, *, limit: int = 200, today: date | None = None) -> bool:
    """Count one page for today; False once the daily limit is used up.

    Serialised between threads and between processes sharing the home.
    Raises OSError when the budget file or its lock is a symlink or cannot be
    written: the caller treats that as a refusal.
    """
    day = (today or date.today()).isoformat()
    home = Path(home)
    path = home / _NAME
    with _LOCK:
        lock_fd = os.open(home / _LOCK_NAME, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
        try:
            fcntl.flock(lock_fd, fcntl.LOCK_EX)
            pages = _load(path, day)
            if pages + 1 > limit:
                return False
            fd, tmp = tempfile.mkstemp(dir=home, prefix=_NAME + ".", suffix=".tmp")
            try:
                with os.fdopen(fd, "w", encoding="utf-8") as fh:
                    json.dump({"day": day, "pages": pages + 1}, fh)
                if os.path.islink(path):
                    raise OSError("budget file is a link")
                os.replace(tmp, path)
            except BaseException:
                try:
                    os.unlink(tmp)
                except OSError:
                    pass
                raise
            return True
        finally:
            os.close(lock_fd)
