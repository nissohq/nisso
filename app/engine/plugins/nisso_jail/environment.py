"""The `nisso_jail` terminal backend: every command and file tool of a bot runs under the share's Seatbelt profile.

the engine keeps one environment for all of a bot's tools. The policy is read again before every command, every poll
of a background process and every tool call. When it changed, or cannot be read, every process of the share is
killed first, and while one is left nothing runs. Nothing here watches the policy in between: an idle bot's
processes go on under the old one until the host kills them.
"""

from __future__ import annotations

import contextlib
import os
import re
import signal
import subprocess
import sys
import threading
import time
import weakref
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path

import psutil
from agent.terminal_env_provider import TerminalEnvironmentProvider
from hermes_constants import get_hermes_home, get_hermes_home_override
from terminal_backends.environment import BaseEnvironment
from terminal_backends.environment_output import _popen_bash

from . import policy, reap, rules, seatbelt

NAME = "nisso_jail"

# nohup wants to leave the login session through launchd, which the jail cannot reach, and the engine starts
# background processes with it. Every command has its own session already, so there is nothing to leave.
_NOHUP = """nohup() { ( trap '' HUP; exec "$@" ); }\n"""
# How the engine stops a background process and an execute_code kernel: in a new command. Seatbelt does not let
# one jailed command signal another, so this one command is carried out here instead.
_STOP = re.compile(
    r"(?:pkill -TERM -P '?\d+'? 2>/dev/null; )?kill '?(\d+)'? 2>/dev/null(?:; true)?",
    re.ASCII,
)

# The names under which the engine files the environments of other bots and other sessions.
_OTHERS_KEY = re.compile(r"default|(?:session|home|profile|shared|sandbox):.*", re.DOTALL)

# Held while a command starts and while a share's processes are killed, so that none starts under a policy that has
# just been replaced, in whichever of the bot's sessions.
_starting = threading.RLock()


@dataclass
class _Group:
    """A command's process group, and its members when last seen. psutil tells processes apart by start time too."""

    leader: subprocess.Popen
    reap: Callable[[], int | None]  # the leader's own poll()
    members: set[psutil.Process] = field(default_factory=set)


class JailEnvironment(BaseEnvironment):
    def __init__(self, home: Path, cwd: str, timeout: int):
        self._home = Path(os.path.realpath(home))
        self._policy = policy.load(home)
        # Every command leads its own process group. These are the groups that may still have members.
        self._groups: dict[int, _Group] = {}
        # Whether anything was started since the last cleanup.
        self._used = False
        with _starting:  # _kill_all iterates the set under the same lock
            _environments.add(self)
        folder = self._policy.folder
        inside = os.path.isdir(cwd) and Path(os.path.realpath(cwd)).is_relative_to(folder)
        super().__init__(cwd=cwd if inside else str(folder), timeout=timeout)
        self.init_session()

    @property
    def cwd(self) -> str:
        """Where the bot works. The engine sets it to the session's own folder, engine-cwd, which the jail keeps shut."""
        return self.in_folder(self._cwd)

    @cwd.setter
    def cwd(self, cwd: str) -> None:
        self._cwd = cwd

    def in_folder(self, cwd: str | None) -> str:
        """`cwd` when it is in the shared folder, or else that folder. Goes by the name alone: what is in the folder is
        the guest's, and what a link leads to is for the jail to refuse."""
        folder = str(self._policy.folder)
        path = os.path.normpath(cwd or folder)
        return path if Path(path).is_relative_to(folder) else folder

    def _usable_cwd(self, cwd):
        # Asked about the session's own folder only. One that the bot names is never swapped for another.
        return self.in_folder(cwd), None

    def get_temp_dir(self) -> str:
        return str(self._policy.tmp)

    def check_policy(self) -> policy.JailPolicy:
        """The policy as it is now. Kills what runs under any other."""
        with _starting:
            try:
                now = policy.load(self._home)
            except BaseException:
                self._kill_all()
                raise
            if now != self._policy:
                self._kill_all()
                self._policy = now
            return now

    def _check_rules(self) -> None:
        """A call that passed keep_jailed may have waited long, for an approval for instance. Once the share is stopped,
        which leaves it no tools, it must not run any more."""
        if rules.is_share(self._home) and not rules.load(self._home).tools & rules.JAILED_TOOLS:
            raise policy.PolicyError("this share has no tool that runs anything")

    def _run_bash(self, cmd_string, *, login=False, timeout=120, stdin_data=None):
        command = ["/bin/bash", *(["-l"] if login else []), "-c", cmd_string]
        with _starting:
            p = self.check_policy()
            self._check_rules()
            self._used = True
            proc = _popen_bash(
                seatbelt.argv(p, command),
                stdin_data,
                env=seatbelt.clean_env(p),
                cwd=str(p.folder),
                start_new_session=True,
            )
            self._groups[proc.pid] = _Group(proc, proc.poll)
        leader_poll = proc.poll

        def poll():
            # The leader's number stays taken until it is reaped. What it leaves behind is looked at before that.
            with contextlib.suppress(OSError):
                if proc.returncode is None and os.waitid(os.P_PID, proc.pid, os.WEXITED | os.WNOHANG | os.WNOWAIT):
                    self._live_groups()
            return leader_poll()

        proc.poll = poll
        return proc

    def _prepare_command(self, command):
        # The base class would hand the owner's sudo password to the command, on its stdin.
        return command, None

    def _wrap_command(self, command, cwd, **kwargs):
        return super()._wrap_command(_NOHUP + self._liveness(command) + command, cwd, **kwargs)

    # --- background processes

    def _liveness(self, command: str) -> str:
        """A `kill -0` that answers for this bot's other commands. Seatbelt says "not permitted" for them,
        which the engine takes to mean that they have ended."""
        if "kill -0" not in command:
            return ""
        pids = [p.pid for members in self._live_groups().values() for p in members]
        cases = "|".join(f'"-0 {pid}"' for pid in pids) or "''"
        return f"""kill() {{ case "$1 $2" in {cases}) return 0;; esac; builtin kill "$@"; }}\n"""

    def _live_groups(self) -> dict[int, set[psutil.Process]]:
        """The groups that still have members, with those; all of them this bot's. Forgets the other groups.

        In time, the system gives the number of an empty group to somebody else's program. While one member that
        was seen before is left, or the leader is not reaped, the number cannot have changed hands.
        """
        found: dict[int, set[psutil.Process]] = {}
        for pid in psutil.pids():
            with contextlib.suppress(OSError, psutil.Error):
                group = os.getpgid(pid)
                if group in self._groups and os.getsid(pid) == group:
                    found.setdefault(group, set()).add(psutil.Process(pid))
        live = {}
        for number, group in list(self._groups.items()):
            members = found.get(number, set())
            if members and (group.leader.returncode is None or members & group.members):
                group.members = members
                live[number] = members
            elif group.reap() is not None:
                self._groups.pop(number, None)
        return live

    def _signal_group(self, number: int, sig: int) -> bool:
        if number not in self._live_groups():
            return False
        with contextlib.suppress(OSError):
            os.killpg(number, sig)
        return True

    def _end_group(self, number: int, sig: int = signal.SIGTERM) -> None:
        self._signal_group(number, sig)
        end = time.monotonic() + 1
        while time.monotonic() < end and number in self._live_groups():
            time.sleep(0.02)
        self._signal_group(number, signal.SIGKILL)

    def _kill_all(self) -> None:
        """Kills every process of the share, those of the bot's other sessions included."""
        with _starting:
            # A command that is only starting is not in the jail yet, so reap would not find it.
            for env in {*_environments, self}:  # self is no longer in there while Python collects it
                if env._home == self._home:
                    for group in list(env._groups.values()):
                        group.leader.kill()
            # The share as last loaded: that is the one whose processes may run, whatever the policy says now.
            if reap.kill_all(self._policy.share_id):
                # No pids here: the engine takes a teardown error with "404" in it to mean that all is gone.
                raise RuntimeError("some processes of this share could not be stopped")

    def execute(self, command, cwd="", *, bounded_capture=False, **kwargs):
        # bounded_capture: a command from the bot itself. That gets only what the jail allows.
        stop = None if bounded_capture else _STOP.fullmatch(command)
        if stop:
            # Allowed from any profile's call: the engine reaps all idle kernels from whichever comes next.
            live = self._live_groups().items()
            group = next((n for n, members in live if any(p.pid == int(stop[1]) for p in members)), None)
            if group:
                self._end_group(group)
            return {"output": "", "returncode": 0 if group else 1}
        # Engine files execute_code kernels and background processes under the session's key, which two
        # shares may have in common. A background thread has no profile of its own.
        profile = get_hermes_home_override()
        if profile and not self.belongs_to(profile):
            raise policy.PolicyError("this environment belongs to another profile")
        try:
            return super().execute(command, cwd, bounded_capture=bounded_capture, **kwargs)
        finally:
            self._live_groups()

    def belongs_to(self, home) -> bool:
        return os.path.realpath(home) == str(self._home)

    def _kill_process(self, proc):
        self._end_group(proc.pid)

    def _force_kill_process(self, proc):
        self._signal_group(proc.pid, signal.SIGKILL)

    def cleanup(self):
        # Engine calls this again when Python collects the object. By then the bot may have a new one, with
        # commands of its own running.
        with _starting:
            if not self._used:
                return
            self._kill_all()
            self._used = False
        for leftover in self._policy.tmp.glob(f"hermes-*-{self._session_id}*"):
            with contextlib.suppress(OSError):
                leftover.unlink()


_environments: weakref.WeakSet[JailEnvironment] = weakref.WeakSet()


def _coding_context_is_off(home: Path) -> bool:
    """With any other value the engine runs git in the folder, outside the jail, and a repository that the bot plants
    there can make git run a command."""
    from agent.coding_context import _coding_mode
    from hermes_cli.config import load_config_readonly, read_user_config_raw

    if not (home / "config.yaml").is_file():
        return False  # with no config the engine may go by somebody else's, and turns every tool on
    read_user_config_raw()  # raises for a broken file; load_config would use an older copy of it
    return _coding_mode(load_config_readonly()) == "off"


def _in_jail(home: Path, task_id: str) -> bool:
    from terminal_backends import lifecycle
    from tools import terminal_tool

    if terminal_tool._get_env_config()["env_type"] != NAME:
        return False
    env = lifecycle.ensure_task_env(task_id)
    key = terminal_tool._resolve_container_task_id(task_id)
    with terminal_tool._env_lock:
        filed = terminal_tool._active_environments
        bare = filed.get(task_id)
        if filed.get(key) is not env:
            return False
        terminal_tool._last_activity[key] = time.time()  # or the idle reaper may take it before the tool runs
    return all(isinstance(e, JailEnvironment) and e.belongs_to(home) for e in (env, bare or env))


def _bound_to_a_share() -> bool:
    """For when get_hermes_home() fails: the profile as the session's own scope names it. The hook's arguments do not
    say, so a call with neither is taken for the owner's."""
    from hermes_scope import current_scope

    homes = []
    with contextlib.suppress(Exception):
        homes.append(get_hermes_home_override())
    with contextlib.suppress(Exception):
        homes.append(current_scope().agent)
    return any(rules.is_share(Path(home)) for home in homes if home)


def _check_policies(home: Path) -> None:
    """Kills what runs under a policy that has changed, in any of the bot's sessions. Raises when one is unusable or
    something was left running."""
    from tools import terminal_tool

    errors = []
    for env in list(terminal_tool._active_environments.values()):
        if isinstance(env, JailEnvironment) and env.belongs_to(home):
            try:
                env.check_policy()
            except Exception as e:
                errors.append(e)
    # A share whose folder was taken away has no policy any more. All of its processes are gone by now, and its
    # other tools need none.
    if not os.path.lexists(home / policy.POLICY_FILE):
        errors = [e for e in errors if not isinstance(e, policy.PolicyError)]
    if errors:
        raise errors[0]


def _is_allowed(tool: str, share: rules.ShareRules) -> bool:
    from tools.registry import registry

    toolset = registry.get_toolset_for_tool(tool) or ""
    if toolset == f"mcp-{rules.GUEST_SERVER}" or tool.startswith(f"mcp__{rules.GUEST_SERVER}__"):
        # The guest's own tools: guest_tools marks and stamps every call of them.
        return share.guest_server == rules.GUEST_SERVER
    if toolset.startswith("mcp-"):
        return toolset.removeprefix("mcp-") in share.mcp_servers
    return tool in share.tools and tool not in rules.NEVER_TOOLS


def _engine_would_parse(path, task_id: str) -> bool:
    """The engine takes documents apart itself, outside the jail."""
    from terminal_backends import lifecycle
    from tools.file_tools import _resolve_path_for_task
    from tools.read_extract import ANYDOC_EXTENSIONS, EXTRACTABLE_EXTENSIONS

    if not isinstance(path, str) or not path:
        return True
    # The engine and the jailed command that reads the file may start from different directories.
    resolved = str(_resolve_path_for_task(path, task_id))
    in_jail = os.path.join(lifecycle.ensure_task_env(task_id).cwd, path)
    names = (path, resolved, os.path.realpath(resolved), os.path.realpath(in_jail))
    return any(Path(n).suffix.lower() in EXTRACTABLE_EXTENSIONS | ANYDOC_EXTENSIONS for n in names)


def _work_in_folder(task_id: str) -> None:
    """The engine completes a file tool's path by itself, from where it thinks that the session works."""
    from terminal_backends import lifecycle
    from tools import terminal_tool

    recorded = terminal_tool.get_session_cwd(task_id)
    cwd = lifecycle.ensure_task_env(task_id).in_folder(recorded)
    if cwd != recorded:
        terminal_tool.record_session_cwd(task_id, cwd)


def _is_own_process(session_id, home: Path) -> bool:
    from terminal_backends.process_registry import process_registry

    env = getattr(process_registry.get(str(session_id)), "env_ref", None)
    return isinstance(env, JailEnvironment) and env.belongs_to(home)


def _may_run(home: Path, tool: str, args: dict, task_id: str) -> bool:
    """For a tool the share allows: whether its sandbox stands."""
    if not _coding_context_is_off(home):
        return False
    if tool not in rules.JAILED_TOOLS:
        return True
    if not _in_jail(home, task_id):
        return False
    _work_in_folder(task_id)
    if tool == "read_file":
        return not _engine_would_parse(args.get("path"), task_id)
    if tool == "process_manage" and args.get("session_id") is not None:
        return _is_own_process(args["session_id"], home)
    return True


_NO_SANDBOX = {"action": "block", "message": "This shared bot's sandbox is not available, so nothing was run."}
_NOT_SHARED = {"action": "block", "message": "This tool is not part of this share, so nothing was run."}


def keep_jailed(tool_name="", args=None, task_id="", **_kwargs) -> dict | None:
    """Before every tool call: refuses a shared bot's, unless the share allows that tool and its sandbox stands."""
    guarded = False  # a share's, or a bot's with the jail for its backend
    try:
        try:
            home = get_hermes_home()
        except Exception:
            guarded = _bound_to_a_share()
            raise
        shared = guarded = rules.is_share(home)
        # Only now: an import that fails must refuse a share's call.
        from tools import terminal_tool
        from tools.calls import _LEGACY_TOOL_ALIASES

        if not shared:
            guarded = terminal_tool._get_env_config()["env_type"] == NAME
            if not guarded:
                return None  # one of the owner's own bots
        elif not rules.is_marked(home):  # missing, or of another engine process that loaded the plugins here
            rules.mark_loaded(home)
        if shared and not task_id:
            # Engine turns it into "default", and its process registry lets such a caller touch every process.
            raise RuntimeError("a share's call has no task id")
        # Before anything else here refuses the call.
        _check_policies(home)
        share = rules.load(home)
        tool = _LEGACY_TOOL_ALIASES.get(tool_name, tool_name)
        # A broken policy stops every tool. Without one, which is a share with no folder, only the jailed ones stop.
        if os.path.lexists(home / policy.POLICY_FILE) or tool in rules.JAILED_TOOLS:
            if policy.load(home).share_id != share.share_id:
                raise policy.PolicyError("the policy of another share")
        if not _is_allowed(tool, share):
            return _NOT_SHARED
        # The engine's terminal takes what is filed under the bare task id when the profile has no environment of its own.
        # It looks after this check, so a task id that can be another bot's key is refused whatever is there now.
        if not _OTHERS_KEY.fullmatch(task_id) and _may_run(home, tool, args or {}, task_id):
            return None
    except Exception:
        if not guarded:
            return None  # one of the owner's own bots
    return _NO_SANDBOX


class JailProvider(TerminalEnvironmentProvider):
    is_remote = False
    is_container = False
    skip_container_guards = False  # the jail does not replace the approvals

    @property
    def name(self) -> str:
        return NAME

    @property
    def display_name(self) -> str:
        return "Nisso share"

    @property
    def default_cwd(self) -> str:
        return str(policy.load(get_hermes_home()).folder)

    def is_available(self) -> bool:
        return sys.platform == "darwin" and os.access(seatbelt.SANDBOX_EXEC, os.X_OK)

    def probe(self) -> tuple[str, str]:
        """For the app, which asks over HTTP: does the engine that answers guard the share whose profile this is?

        A tool that no share has goes through the engine's own check before a tool call. Only our hook, with this
        share's rules read, refuses it with this message. The file that names this process is then there again too.
        """
        home = get_hermes_home()
        if not rules.is_share(home):
            return super().probe()
        from hermes_cli.plugins import resolve_pre_tool_block

        answer = resolve_pre_tool_block("nisso_jail_probe", {}, task_id="nisso-jail-probe", session_id="")
        if self.is_available() and answer == _NOT_SHARED["message"] and rules.is_marked(home):
            return "ready", f"guarding pid={os.getpid()}"
        return "unavailable", "this share is not guarded"

    def create_environment(self, *, cwd: str, timeout: int, **_kwargs) -> JailEnvironment:
        if not self.is_available():
            raise RuntimeError("nisso_jail needs macOS with sandbox-exec; nothing was run")
        # Follows the profile of this call. os.environ is the profile the engine was started with.
        return JailEnvironment(get_hermes_home(), cwd, timeout)
