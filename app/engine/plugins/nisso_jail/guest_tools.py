"""The guest's own tools: the MCP server `nisso_guest` of a share. A conversation in which they were on offer is marked for
good in `<share home>/nisso-guest-tools.json`, and from then on the shared memory gets nothing from it (nisso_memory reads
the file). A turn or a call that cannot be marked does not go on, and a request to the model that cannot be marked goes
without the guest's tools. Imports without the engine.

The turn that runs is recorded too, in `<share home>/nisso-guest-turns.json` (`{"version": 1, "turns": {session: turn},
"ended": {session: turn}}`, `ended` only when there is one): `mark_offered_turn` writes the engine's id of each turn of a share
with the guest's server before the model is asked, and `end_recorded_turn` notes its end, so the host relays a call only
when its stamp is the turn that runs now (Ruling R9). A turn that cannot be recorded does not go on.

Three marks: `mark_offered_turn` before the model, from the registry; `mark_sent_tools` from the very request that the model
gets, so a tool withdrawn between the turn's tool refresh and the first mark is still caught; `mark_guest_tool` before a call.

nisso_memory's share.py reads and writes the same file with code of its own: the two plugins import nothing of each other.
"""

from __future__ import annotations

import contextlib
import fcntl
import json
import os
import stat
import tempfile
import threading
from pathlib import Path

from . import rules

MARK_FILE = "nisso-guest-tools.json"
TURNS_FILE = "nisso-guest-turns.json"
LOCK_FILE = ".nisso-guest-tools.lock"  # of both files
MAX_TURNS = 1000  # conversations whose turn is kept; the oldest go first
VERSION = 1
GUEST_SERVER = rules.GUEST_SERVER  # "nisso_guest"
TOOLSET = f"mcp-{GUEST_SERVER}"
TURN_ARG = "_nisso_turn"
# How the engine names an MCP server's tools. Every guest's server has this name, so the name alone is enough.
_PREFIX = f"mcp__{GUEST_SERVER}__"

_NOT_MARKED_TURN = {
    "action": "block",
    "message": "This conversation had the guest's own tools on offer and could not be marked as such, so it does not go on.",
}
_NOT_MARKED_CALL = {
    "action": "block",
    "message": "This call of the guest's own tools could not be marked as part of this conversation, so nothing was run.",
}

_writing = threading.Lock()  # flock() keeps other processes out; this, the other threads of this one


class MarkError(Exception):
    """The mark file cannot be read or written."""


def _load(path: Path) -> dict | None:
    """The file's JSON object of this version; None when there is no file. Raises MarkError for anything else."""
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
    except FileNotFoundError:
        return None
    except OSError as e:
        raise MarkError(f"cannot open {path.name}: {e}") from e
    try:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            raise MarkError(f"{path.name} is not a file")
        with open(fd, encoding="utf-8", closefd=False) as f:
            data = json.loads(f.read())
    except (OSError, ValueError, RecursionError) as e:
        raise MarkError(f"cannot read {path.name}: {e}") from e
    finally:
        os.close(fd)
    if not isinstance(data, dict) or type(data.get("version")) is not int or data["version"] != VERSION:
        raise MarkError(f"unknown {path.name}")
    return data


def _read(home: Path) -> list[str] | None:
    """The sessions marked; None when there is no file. Raises MarkError for anything else that is not a good file."""
    data = _load(home / MARK_FILE)
    if data is None:
        return None
    sessions = data.get("sessions")
    if not isinstance(sessions, list) or not all(isinstance(s, str) and s for s in sessions):
        raise MarkError("bad sessions")
    return sessions


def used(home: Path, session_id: str) -> bool:
    """Whether the conversation is marked. A file that cannot be read counts as marked."""
    try:
        return session_id in (_read(Path(home)) or [])
    except MarkError:
        return True


@contextlib.contextmanager
def _locked(home: Path):
    with _writing:
        lock = os.open(home / LOCK_FILE, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
        try:
            fcntl.flock(lock, fcntl.LOCK_EX)
            yield
        finally:
            os.close(lock)  # and with it the flock


def _write(home: Path, name: str, data: dict) -> None:
    """Atomically, 0600, file and folder on the disk."""
    fd, temp = tempfile.mkstemp(prefix=f".{name}.", dir=home)
    try:
        with open(fd, "w", encoding="utf-8") as f:
            json.dump(data, f)
            f.flush()
            os.fsync(f.fileno())
        os.replace(temp, home / name)
        _sync_folder(home)
    except BaseException:
        with contextlib.suppress(OSError):
            os.unlink(temp)
        raise


def mark(home: Path, session_id: str) -> None:
    """Marks the conversation for good. Raises when it cannot; a file that cannot be read is left as it is."""
    if not isinstance(session_id, str) or not session_id:
        raise MarkError("no session to mark")
    home = Path(home)
    with _locked(home):
        sessions = _read(home) or []
        if session_id in sessions:
            return
        _write(home, MARK_FILE, {"version": VERSION, "sessions": [*sessions, session_id]})


def _is_map(value) -> bool:
    return isinstance(value, dict) and all(isinstance(k, str) and k and isinstance(v, str) and v for k, v in value.items())


def _record(home: Path) -> tuple[dict[str, str], dict[str, str]]:
    """The turn of each conversation, and those that ended."""
    data = _load(home / TURNS_FILE)
    if data is None:
        return {}, {}
    turns, ended = data.get("turns"), data.get("ended", {})
    if not _is_map(turns) or not _is_map(ended):
        raise MarkError("bad turns")
    return turns, ended


def _turns(home: Path) -> dict[str, str]:
    return _record(home)[0]


def _write_record(home: Path, turns: dict[str, str], ended: dict[str, str]) -> None:
    turns = dict(list(turns.items())[-MAX_TURNS:])
    ended = {k: v for k, v in ended.items() if turns.get(k) == v}
    _write(home, TURNS_FILE, {"version": VERSION, "turns": turns, **({"ended": ended} if ended else {})})


def recorded_turn(home: Path, session_id: str) -> str | None:
    """The engine's id of the turn that runs, or ran last, in the conversation; None for none. Raises MarkError when the file
    cannot be read."""
    return _turns(Path(home)).get(session_id)


def recorded_session(home: Path, turn_id: str) -> str | None:
    """The conversation this turn was recorded under; None when it was not. Raises MarkError when the file cannot be read.
    """
    return next((session for session, turn in _turns(Path(home)).items() if turn == turn_id), None)


def record_turn(home: Path, session_id: str, turn_id: str) -> None:
    """This turn is the one that runs now in the conversation. Raises when it cannot be recorded; a file that cannot be
    read is left as it is."""
    if not isinstance(session_id, str) or not session_id or not isinstance(turn_id, str) or not turn_id:
        raise MarkError("no session or turn to record")
    home = Path(home)
    with _locked(home):
        turns, ended = _record(home)
        turns = {k: v for k, v in turns.items() if k != session_id}
        turns[session_id] = turn_id  # the latest last
        _write_record(home, turns, ended)


def turn_ended(home: Path, session_id: str) -> bool:
    """Whether the conversation's recorded turn ended. Raises MarkError when the file cannot be read."""
    turns, ended = _record(Path(home))
    return session_id in turns and ended.get(session_id) == turns[session_id]


def end_turn(home: Path, turn_id: str) -> None:
    """The turn ended, if it is still the one recorded for its conversation. Raises when it cannot be written."""
    home = Path(home)
    with _locked(home):
        turns, ended = _record(home)
        session = next((k for k, v in turns.items() if v == turn_id), None)
        if session is None or ended.get(session) == turn_id:
            return
        _write_record(home, turns, {**ended, session: turn_id})


def _sync_folder(home: Path) -> None:
    """After a rename: the folder's entry for the new file is on the disk too."""
    fd = os.open(home, os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def _may_have_guest_server(home: Path) -> bool:
    """Whether the share's rules give it the guest's server; rules that cannot be read may."""
    try:
        return rules.load(home).guest_server is not None
    except rules.RulesError:
        return True


def offered(scope) -> bool:
    """Whether a tool of the guest's server is registered for this profile's scope (its home)."""
    from tools.registry import registry

    with registry._lock:
        return bool(registry._toolset_entries(TOOLSET, str(scope)))


def _is_guest_tool(tool_name: str) -> bool:
    if isinstance(tool_name, str) and tool_name.startswith(_PREFIX):
        return True
    from tools.registry import registry

    return registry.get_toolset_for_tool(tool_name) == TOOLSET


def _share_home() -> Path | None:
    """The share whose call this is; None for an owner's bot. Raises when it cannot tell, but a share it may be."""
    from hermes_constants import get_hermes_home

    try:
        home = get_hermes_home()
    except Exception:
        bound = False
        with contextlib.suppress(Exception):
            from .environment import _bound_to_a_share

            bound = _bound_to_a_share()
        if bound:
            raise
        return None
    return Path(home) if rules.is_share(home) else None


def mark_offered_turn(session_id="", turn_id="", **_kwargs) -> dict | None:
    """pre_llm_call: after the turn's tools were refreshed and before the model sees them. When a guest tool is among them,
    the conversation is marked before the model is asked; when it cannot be, the turn stops."""
    try:
        home = _share_home()
        if home is None:
            return None  # one of the owner's own bots
    except Exception:
        return _NOT_MARKED_TURN
    try:
        # Only a share with the guest's server asks the registry, so no other depends on how the engine keeps it.
        if _may_have_guest_server(home):
            # First: from now on no call stamped with a turn before this one is relayed (Ruling R9).
            record_turn(home, session_id, turn_id)
            if offered(home):
                mark(home, session_id)
        return None
    except Exception:
        return _NOT_MARKED_TURN


def end_recorded_turn(session_id="", turn_id="", **_kwargs) -> None:
    """on_session_end, fired at the end of every turn (agent/turn_finalizer.py, also after an interrupt or an error): the
    turn is recorded as ended, so the host relays no call stamped with it, also before the next turn is recorded. By the
    turn, not the session: a compression may have given the conversation a new id. An observer: it never raises; a
    turn whose end cannot be recorded is still refused once the next is recorded."""
    with contextlib.suppress(Exception):
        home = _share_home()
        if home is not None and isinstance(turn_id, str) and turn_id and _may_have_guest_server(home):
            end_turn(home, turn_id)


def mark_guest_tool(tool_name="", args=None, task_id="", session_id="", turn_id="", **_kwargs) -> dict | None:
    """pre_tool_call: marks the conversation again before a guest tool runs, and stamps the call with its session and turn,
    over anything of that name that the model put in. The host ties the call to the guest's message by the stamp.

    The session is the one the turn was recorded under as it began: a compression that is not done in place gives the
    conversation a new id in the middle of a turn, and the engine's id of the turn, and the host's of the conversation, stay.
    Both are marked."""
    try:
        home = _share_home()
        if home is None:
            return None  # one of the owner's own bots
        if not _is_guest_tool(tool_name):
            return None
        if not turn_id or not isinstance(turn_id, str):
            raise MarkError("a guest call with no turn")
        mark(home, session_id)
        own = recorded_session(home, turn_id) or session_id
        if own != session_id:
            mark(home, own)
    except Exception:
        return _NOT_MARKED_CALL
    return {"action": "modify", "args": {TURN_ARG: {"session": own, "turn": turn_id}}}


def _tool_name(tool) -> str | None:
    """A tool of the request in any provider's shape: chat completions, Anthropic, Responses."""
    if not isinstance(tool, dict):
        return None
    function = tool.get("function")
    name = function.get("name") if isinstance(function, dict) else tool.get("name")
    return name if isinstance(name, str) else None


def _without_guest_tools(request: dict) -> dict:
    kept = [t for t in request.get("tools") or [] if not (_tool_name(t) or "").startswith(_PREFIX)]
    out = {k: v for k, v in request.items() if k != "tools"}
    if kept:
        out["tools"] = kept
    else:
        out.pop("tool_choice", None)
        out.pop("parallel_tool_calls", None)
    return out


def mark_sent_tools(request=None, session_id="", turn_id="", **_kwargs) -> dict | None:
    """llm_request middleware: the request as it goes to the model. When it carries a guest tool, the conversation is
    marked first; when it cannot be, the request goes without the guest's tools. Never raises: the engine would send the
    request as it was."""
    if not isinstance(request, dict) or not isinstance(request.get("tools"), list):
        return None
    try:
        if not any((_tool_name(t) or "").startswith(_PREFIX) for t in request["tools"]):
            return None
        home = _share_home()
        if home is None:
            return None  # one of the owner's own bots
        mark(home, session_id)
        return None
    except Exception:
        pass
    try:
        return {"request": _without_guest_tools(request), "source": "nisso_jail",
                "reason": "the conversation could not be marked as one with the guest's own tools"}
    except Exception:  # noqa: BLE001 - a request that is no dict of tools was not one we could mark
        return {"request": {k: v for k, v in request.items() if k not in ("tools", "tool_choice")}}
