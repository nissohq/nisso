"""The Seatbelt profile of a share, and how to run a command under it.

The profile denies everything and lists what is allowed. It has no network rule and no mach-lookup rule, so
a jailed command cannot find a process outside the jail to do the work for it. That covers new connections
only. The port to launchd that every process inherits needs no lookup and no rule stops its use, so
launcher.py drops it before the jail starts.
"""

from __future__ import annotations

import os
import sys
import unicodedata
from collections.abc import Iterable
from pathlib import Path

from .policy import JailPolicy, PolicyError

_LAUNCHER = Path(__file__).resolve().with_name("launcher.py")
SANDBOX_EXEC = "/usr/bin/sandbox-exec"
_CLT = Path("/Library/Developer/CommandLineTools")
_SYSTEM = (
    "/usr/lib", "/usr/bin", "/bin", "/usr/share", "/System/Library", "/System/Cryptexes",
    "/private/var/db/dyld", "/private/etc/ssl", str(_CLT),
)  # fmt: skip
# Not all of sysctl: kern.procargs2 hands out the environment of every process of this user, the engine's
# API keys included. These are what Python (os.uname, cpu_count), git and the usual build tools ask.
_SYSCTL_PREFIXES = ("hw.", "machdep.cpu.")
_SYSCTL_NAMES = (
    "kern.argmax", "kern.boottime", "kern.hostname", "kern.maxfilesperproc", "kern.maxproc", "kern.ngroups",
    "kern.osproductversion", "kern.osrelease", "kern.ostype", "kern.osversion", "kern.version", "vm.loadavg",
)  # fmt: skip
# The operation and name that tell a share's processes from all others; see reap.py. The rule opens nothing: no such
# preferences exist, and the service that would hand them out is out of reach. Not a file: macOS answers "no" for a
# path that does not exist, whatever the profile says.
MARKER_OPERATION = "user-preference-read"

# What programs of the owner's, outside the jail, run or obey merely because it lies in a folder they work in. git runs
# what a repository's config says; HEAD is there because without one no folder is a bare repository. The rest is what
# The engine loads by itself (v0.23.6: agent/prompt_builder.py, subdirectory_hints.py, skill_utils.py, hermes_cli/plugins.py).
# The bot may read them, and whatever is in a folder of such a name, but not make, change, move or remove them.
OBEYED = (
    ".git", "HEAD",
    ".hermes.md", "HERMES.md", "AGENTS.override.md", "AGENTS.md", "CLAUDE.md", ".cursorrules", ".cursor", ".hermes", ".agents",
    # What Claude Code, Codex, Gemini CLI, editors, direnv and version managers take from a folder they are opened in:
    # instructions, settings with hooks or MCP servers, tasks that run when the folder opens, tools to put on PATH.
    "CLAUDE.local.md", ".claude", ".mcp.json", ".codex", ".gemini", "GEMINI.md", ".vscode", ".idea", ".devcontainer",
    ".envrc", ".tool-versions", "mise.toml", ".mise.toml", "mise.local.toml", ".mise.local.toml", ".mise", ".nvmrc", ".python-version",
    "mise.*.toml", ".mise.*.toml", ".config/mise.toml", ".config/mise", "mise/config.toml", ".rtx.toml", ".node-version",
    ".devcontainer.json", ".zed", ".helix", ".nvim.lua", ".exrc", ".aider.conf.yml", ".windsurf", ".kiro", ".clinerules", ".continue",
)  # fmt: skip
_DEVICES = ("/dev/null", "/dev/zero", "/dev/random", "/dev/urandom", "/dev/tty", "/dev/fd")


def _python(p: JailPolicy) -> Path:
    """The running Python's own folder. It is readable in the jail, so it must not hold the profile home;
    the engine runs from it, unjailed, so the bot must not be able to write to it."""
    prefix = Path(os.path.realpath(sys.base_prefix))
    if p.tmp.is_relative_to(prefix):
        raise PolicyError(f"Python's folder contains the profile home: {prefix}")
    if p.folder.is_relative_to(prefix) or prefix.is_relative_to(p.folder):
        raise PolicyError(f"the shared folder overlaps Python's: {prefix}")
    return prefix


def marker(share_id: str) -> str:
    return f"nisso-jail.{share_id}"


def _quote(path: Path | str) -> str:
    text = str(path)
    if any(unicodedata.category(c) in ("Cc", "Cs") for c in text):
        raise PolicyError(f"control character in a path: {text!r}")
    return '"' + text.replace("\\", "\\\\").replace('"', '\\"') + '"'


def _rule(operations: str, filter_name: str, paths: Iterable[Path | str]) -> str:
    return f"(allow {operations} {' '.join(f'({filter_name} {_quote(p)})' for p in paths)})"


def _inside(path: Path) -> str:
    """What is in the folder, but not the folder itself: a bot that could replace its own folder with a
    link would choose where the next command's jail is."""
    return f"(allow file-write* (require-all (subpath {_quote(path)}) (require-not (literal {_quote(path)}))))"


def _named(name: str) -> str:
    """A regular expression for a name however it is spelt. The disk may know it by other characters as well: APFS takes
    a long s for an s, HFS+ skips invisible ones. So any that are not ASCII may be there. A `*` stands for any part of a
    name, a `/` parts a folder from what is in it."""
    other = "[^ -~]"
    out = f"{other}*"
    for c in name:
        if c == "*":
            out += "[^/]*"
            continue
        letter = f"[{c.lower()}{c.upper()}]" if c.isalpha() else f"[{c}]"
        out += (f"({letter}|{other})" if c in "sS" else letter) + f"{other}*"
    return out


def _not_obeyed(root: Path) -> str:
    """Nothing in this folder may get such a name, or be changed in a folder of such a name. What the folder itself lies
    in does not count: the engine's own home may be called .hermes. (The path up to there by its length: no need to quote.)"""
    up_to_here = "/[^/]+" * len(root.relative_to("/").parts)
    names = " ".join(f'#"^{up_to_here}/(.*/)?{_named(name)}(/|$)"' for name in OBEYED)
    return f"(deny file-write* (require-all (subpath {_quote(root)}) (regex {names})))"


def render(p: JailPolicy) -> str:
    readable = [*map(Path, _SYSTEM), _python(p), *([p.skills] if p.skills else []), p.tmp, p.folder]
    ancestors = sorted({a for path in readable for a in path.parents})
    return "\n".join([
        "(version 1)",
        "(deny default)",
        # Running a file does not count as reading it, so this needs the same list as reading.
        _rule("process-exec", "subpath", readable),
        "(allow process-fork)",
        "(allow signal (target same-sandbox))",
        _rule("sysctl-read", "sysctl-name-prefix", _SYSCTL_PREFIXES),
        _rule("sysctl-read", "sysctl-name", _SYSCTL_NAMES),
        # (deny default) does not cover these, measured on macOS 27.0.1: the process list, the Mac's
        # serial number, firmware variables, and System V IPC, whose few slots outlive the command and are
        # shared by the whole Mac. (deny ipc-sysv*) has no effect on that last one.
        "(deny process-info*)",
        "(deny iokit-get-properties)",
        "(deny nvram*)",
        "(deny syscall-unix (syscall-number SYS_shmget SYS_msgget SYS_semget))",
        "(allow process-info* (target self))",
        "(allow pseudo-tty)",
        _rule("file-read*", "subpath", readable),
        _rule("file-read-metadata", "literal", ancestors),
        _rule("file-read* file-write-data", "subpath", _DEVICES),
        # dyld reads the root folder's own list of names; without this nothing starts, not even bash.
        _rule("file-read-data", "literal", ["/"]),
        # /bin/sh asks this link which shell it is.
        _rule("file-read*", "literal", ["/private/var/select/sh"]),
        # git gives up unless it can see that there is no system-wide config; it cannot read one.
        _rule("file-read-metadata", "literal", ["/etc", "/private/etc/gitconfig"]),
        _rule(MARKER_OPERATION, "preference-domain", [marker(p.share_id)]),
        *map(_inside, [p.tmp, *([p.folder] if p.write else [])]),
        # Last, so that they outweigh those. In the temp folder too: one made there could be moved over.
        *map(_not_obeyed, [p.tmp, p.folder]),
        "",
    ])  # fmt: skip


def argv(p: JailPolicy, command: list[str]) -> list[str]:
    """The only safe way to run a command: the profile alone leaves launchd within reach."""
    # -I and -S: nothing from the environment, the current folder (the bot's) or site-packages is loaded.
    python = os.path.realpath(sys.executable)
    return [python, "-I", "-S", str(_LAUNCHER), SANDBOX_EXEC, "-p", render(p), *command]


def clean_env(p: JailPolicy) -> dict[str, str]:
    """The whole environment of a jailed command. Nothing comes from the engine's own."""
    # The CommandLineTools come first: the python3 and git in /usr/bin are shims that call xcrun.
    clt = _CLT.is_dir()
    path = [f"{_python(p)}/bin", *([f"{_CLT}/usr/bin"] if clt else []), "/usr/bin", "/bin"]
    env = {"HOME": str(p.tmp), "TMPDIR": str(p.tmp), "LANG": "en_US.UTF-8", "PATH": ":".join(path)}
    if clt:
        env["DEVELOPER_DIR"] = str(_CLT)
    return env
