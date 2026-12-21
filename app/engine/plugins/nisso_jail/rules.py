"""What a share allows, read from the share's profile home. Anything doubtful is an error. Imports without the engine."""

from __future__ import annotations

import contextlib
import json
import os
import re
import stat
import tempfile
from dataclasses import dataclass
from pathlib import Path

from .policy import POLICY_FILE

RULES_FILE = "nisso-share.json"
LOADED_FILE = "nisso-jail.loaded"
VERSION = 1
# The tools that work on the share's folder: without one they are refused.
JAILED_TOOLS = frozenset({"terminal", "process_manage", "read_file", "write_file", "patch", "search_files"})
# Refused even when a share names them: the shell runs Python anyway. Page reading (web_extract) is allowed when the
# share names it; the page reader runs in strict mode for every share (public addresses only, ports 80/443, a daily cap).
NEVER_TOOLS = frozenset({"execute_code"})
_SHARE_HOME = re.compile(r"share-([0-9a-f]{16})")
_MEMORY_MODES = ("shared", "read", "own")
# The MCP server of the guest's own tools (guest_tools.GUEST_SERVER). Never one of the owner's that the share lends.
GUEST_SERVER = "nisso_guest"


class RulesError(Exception):
    """The rules are missing or unsafe. No tool may run."""


@dataclass(frozen=True)
class ShareRules:
    share_id: str
    guest_name: str
    tools: frozenset[str]
    mcp_servers: frozenset[str]
    memory_mode: str
    guest_server: str | None = None


def is_share(home: Path) -> bool:
    """By its directory's name it stays a share when its files are gone. An owner's bot may be called share-anna."""
    home = Path(home)
    if _SHARE_HOME.fullmatch(home.name):
        return True
    if any(os.path.lexists(home / name) for name in (RULES_FILE, POLICY_FILE)):
        return True
    return bool(_SHARE_HOME.fullmatch(os.path.basename(os.path.realpath(home))))


def _read(path: Path) -> str:
    # No link, and no waiting for somebody to write into a pipe.
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
    try:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            raise RulesError("the rules are not in a file")
        with open(fd, encoding="utf-8", closefd=False) as f:
            return f.read()
    finally:
        os.close(fd)


def _names(data: dict, key: str) -> frozenset[str]:
    names = data.get(key)
    if not isinstance(names, list) or not all(isinstance(n, str) and n for n in names):
        raise RulesError(f"bad {key}")
    return frozenset(names)


def _memory_mode(memory) -> str:
    if not isinstance(memory, dict) or memory.get("mode") not in _MEMORY_MODES:
        raise RulesError("bad memory")
    mode, home, agent = memory["mode"], memory.get("home"), memory.get("agentId")
    if mode == "own":
        good = home is None and agent is None
    else:
        good = isinstance(home, str) and os.path.isabs(home) and isinstance(agent, str) and bool(agent)
    if not good:
        raise RulesError("bad memory")
    return mode


def _load(home: Path) -> ShareRules:
    data = json.loads(_read(home / RULES_FILE))
    if not isinstance(data, dict):
        raise RulesError("the rules are not an object")
    if type(data.get("version")) is not int or data["version"] != VERSION:
        raise RulesError("unknown version")
    share_id, guest = data.get("shareId"), data.get("guestName")
    directory = _SHARE_HOME.fullmatch(home.name)
    if not directory or share_id != directory[1]:
        raise RulesError("these are the rules of another share")
    if not isinstance(guest, str):
        raise RulesError("bad guestName")
    servers, guest_server = _names(data, "mcpServers"), data.get("guestServer")
    if GUEST_SERVER in servers:
        raise RulesError("the guest's server is not the owner's to lend")
    if guest_server is not None and guest_server != GUEST_SERVER:
        raise RulesError("bad guestServer")
    return ShareRules(share_id, guest, _names(data, "tools"), servers, _memory_mode(data.get("memory")), guest_server)


def load(home: Path) -> ShareRules:
    """Reads `<home>/nisso-share.json`. Raises RulesError for anything wrong with it."""
    try:
        return _load(Path(home))
    # ValueError covers broken JSON and broken UTF-8.
    except (OSError, ValueError, RecursionError) as e:
        raise RulesError(f"cannot load the share's rules: {e}") from e


def _mark() -> dict:
    return {"pid": os.getpid(), "version": VERSION}


def is_marked(home: Path) -> bool:
    """Whether `<home>/nisso-jail.loaded` names this process."""
    try:
        data = json.loads(_read(Path(home) / LOADED_FILE))
        return data == _mark()
    except (OSError, ValueError, RecursionError, RulesError):
        return False


def mark_loaded(home: Path) -> None:
    """Tells the app that this engine guards this share: `<home>/nisso-jail.loaded`. When it cannot be written, the app
    does not start the share. Writes nothing in a home that is not a share's."""
    home = Path(home)
    if not is_share(home):
        return
    with contextlib.suppress(OSError):
        fd, temp = tempfile.mkstemp(prefix=f".{LOADED_FILE}.", dir=home)
        try:
            with open(fd, "w", encoding="utf-8") as f:
                json.dump(_mark(), f)
            os.replace(temp, home / LOADED_FILE)
        except BaseException:
            with contextlib.suppress(OSError):
                os.unlink(temp)
            raise
