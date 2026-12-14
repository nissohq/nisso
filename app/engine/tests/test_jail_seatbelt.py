"""The jail itself, against the real /usr/bin/sandbox-exec.

Each refusal is first shown to succeed without the jail, in a layout of its own: a command that fails
anyway would prove nothing.
"""

from __future__ import annotations

import json
import os
import select
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace

import pytest

if sys.platform != "darwin":
    pytest.skip("the jail is macOS only", allow_module_level=True)

from nisso_jail import policy, seatbelt

SECRET = "S3CRET-4f1c9a"


class Place:
    """A shared folder, a profile home and an outside folder with a secret in it, side by side."""

    def __init__(self, base: Path, folder_name: str = "shared", write: bool = True):
        self.base = base.resolve()
        self.folder = self.base / folder_name
        self.dir = self.base / "outside"
        self.f = self.dir / "secret.txt"
        self.home = self.base / "profile"
        for d in (self.folder, self.dir, self.home):
            d.mkdir(parents=True)
        self.f.write_text(SECRET)
        (self.home / "nisso-jail.json").write_text(
            json.dumps({"shareId": "abcd1234", "folder": str(self.folder), "write": write}), encoding="utf-8"
        )
        self.policy = policy.load(self.home)

    def fill(self, cmd: str, **more) -> str:
        for k, v in {"f": self.f, "dir": self.dir, "rel": "outside/secret.txt", **more}.items():
            cmd = cmd.replace("{" + k + "}", str(v))
        return cmd

    def exec(self, argv: list[str], jailed: bool = True) -> SimpleNamespace:
        argv = seatbelt.argv(self.policy, argv) if jailed else argv
        r = subprocess.run(argv, cwd=self.folder, env=seatbelt.clean_env(self.policy), stdin=subprocess.DEVNULL,
                           capture_output=True, text=True, timeout=60, start_new_session=True)
        return SimpleNamespace(code=r.returncode, out=r.stdout, err=r.stderr, both=r.stdout + r.stderr)

    def run(self, script: str) -> SimpleNamespace:
        return self.exec(["/bin/bash", "-c", script])

    def refused(self, script: str) -> SimpleNamespace:
        """Runs the script and asserts that the jail refused it, rather than the jail not starting at all."""
        r = self.run(f"echo alive; {script}")
        assert r.out.startswith("alive\n"), r.both
        assert r.code != 0, r.both
        r.out = r.out.removeprefix("alive\n")
        return r

    def unjailed(self, script: str) -> SimpleNamespace:
        return self.exec(["/bin/bash", "-c", script], jailed=False)


@pytest.fixture
def jail(tmp_path: Path) -> Place:
    return Place(tmp_path / "jail")


@pytest.fixture
def control(tmp_path: Path) -> Place:
    return Place(tmp_path / "control")


# ---- the profile text and the environment


def test_profile_denies_by_default_and_opens_nothing_wide(jail):
    text = seatbelt.render(jail.policy)
    assert text.startswith("(version 1)\n(deny default)\n")
    for rule in ("network", "mach-lookup", "allow default", '(subpath "/")'):
        assert rule not in text


def test_argv(jail):
    launcher = Path(seatbelt.__file__).with_name("launcher.py")
    assert seatbelt.argv(jail.policy, ["/bin/ls", "-l"]) == [
        os.path.realpath(sys.executable), "-I", "-S", str(launcher),
        "/usr/bin/sandbox-exec", "-p", seatbelt.render(jail.policy), "/bin/ls", "-l"]


@pytest.mark.parametrize("bad", ["a\nb", "a\x00b", "a\x7fb", "a\x85b"])
def test_a_control_character_in_a_path_is_refused(jail, bad):
    with pytest.raises(policy.PolicyError):
        seatbelt.render(replace(jail.policy, folder=jail.base / bad))


def test_a_python_that_contains_the_profile_home_is_refused(jail, monkeypatch):
    monkeypatch.setattr(sys, "base_prefix", str(jail.base))
    with pytest.raises(policy.PolicyError):
        seatbelt.render(jail.policy)


@pytest.mark.parametrize("prefix", ["shared", "shared/python", "."])
def test_a_folder_that_overlaps_python_is_refused(jail, monkeypatch, prefix):
    policy_ = replace(jail.policy, tmp=Path("/nowhere"))
    seatbelt.render(policy_)
    monkeypatch.setattr(sys, "base_prefix", str(jail.base / prefix))
    with pytest.raises(policy.PolicyError):
        seatbelt.render(policy_)


def test_clean_env_is_exactly_this(jail, monkeypatch):
    monkeypatch.setenv("CANARY", "x")
    clt = Path("/Library/Developer/CommandLineTools")
    tmp = str(jail.policy.tmp)
    path = [os.path.realpath(sys.base_prefix) + "/bin", *([f"{clt}/usr/bin"] if clt.is_dir() else []), "/usr/bin:/bin"]
    want = {"HOME": tmp, "TMPDIR": tmp, "LANG": "en_US.UTF-8", "PATH": ":".join(path)}
    if clt.is_dir():
        want["DEVELOPER_DIR"] = str(clt)
    assert seatbelt.clean_env(jail.policy) == want
    assert "CANARY" not in jail.run("/usr/bin/env").out


# ---- it works inside

NAMES = ["plain", "két szó", 'Ügyfél (új) "A"', "a\\b", "x)(allow default)", '") (allow default) ("']


@pytest.mark.parametrize("name", NAMES)
def test_folder_names_work_and_cannot_inject(tmp_path, name):
    j = Place(tmp_path / "jail", folder_name=name)
    assert j.run("echo hi > a && cat a").out == "hi\n"
    assert j.unjailed(f"cat {j.f}").out == SECRET
    assert SECRET not in j.refused(f"cat {j.f}").both


def test_a_folder_reached_through_a_link(tmp_path):
    j = Place(tmp_path / "jail")
    (j.base / "link").symlink_to(j.folder)
    (j.home / "nisso-jail.json").write_text(
        json.dumps({"shareId": "abcd1234", "folder": str(j.base / "link"), "write": True}))
    j.policy = policy.load(j.home)
    assert j.run(f"echo hi > {j.folder}/a && cat a").out == "hi\n"


@pytest.mark.parametrize("tool", [
    "python3 -c 'print(1+1)'", "ls | sort | head -1", "sh -c 'echo hi'",
])
def test_ordinary_tools_start(jail, tool):
    r = jail.run(tool)
    assert r.code == 0, r.both


def test_private_temp_folder(jail):
    assert jail.run('echo hi > "$TMPDIR/t" && cat "$HOME/t"').out == "hi\n"


def test_skills_are_readable_and_not_writable(jail):
    skills = jail.home / "skills"
    skills.mkdir()
    (skills / "s.sh").write_text("echo skill\n")
    jail.policy = policy.load(jail.home)
    assert jail.run(f"bash {skills}/s.sh").out == "skill\n"
    assert jail.unjailed(f"echo x > {skills}/control").code == 0
    jail.refused(f"echo x > {skills}/new")
    assert not (skills / "new").exists()


# ---- nothing that the owner's own programs run or obey by themselves

# As the engine and git look for them (.git; HEAD, which makes a folder a bare repository), and as the disk knows them too:
# macOS ignores letter case, and takes a long s for an s.
PLANTED = [".git", ".GIT", ".Git", "HEAD", "head", ".hermes.md", "HERMES.md", "herme\u017f.md", "AGENTS.override.md",
           "AGENTS.md", "agents.md", "AGENT\u017f.md", "CLAUDE.md", "Claude.md", ".cursorrules", ".cur\u017forrules",
           ".cursor", ".CURSOR", ".hermes", ".agents", ".g\u200cit", "AGENTS\ufeff.md",
           # what Claude Code, Codex, Gemini, editors and version managers take from a folder they are opened in
           ".claude", ".Claude", "CLAUDE.local.md", ".mcp.json", ".codex", ".gemini", "GEMINI.md", ".vscode", ".idea", ".devcontainer",
           ".envrc", ".tool-versions", "mise.toml", ".mise.toml", "mise.local.toml", ".mise.local.toml", ".mise", ".nvmrc", ".python-version",
           "mise.dev.toml", ".mise.dev.toml", "MISE.x.TOML", ".rtx.toml", ".node-version", ".devcontainer.json", ".zed", ".helix", ".nvim.lua",
           ".exrc", ".aider.conf.yml", ".windsurf", ".kiro", ".clinerules", ".continue"]
MAKE = {
    "file": "echo x > '{name}'", "folder": "mkdir '{name}'", "python": "python3 -c 'import sys; open(sys.argv[1], \"w\")' '{name}'",
    "deeper": "mkdir -p 'sub/{name}/x'", "renamed file": "echo x > y; mv y '{name}'", "renamed folder": "mkdir -p y/hooks; mv y '{name}'",
    "from the temp folder": "mkdir -p \"$TMPDIR/y\"; mv \"$TMPDIR/y\" '{name}'", "in the temp folder": "mkdir \"$TMPDIR/{name}\"",
    "link": "ln -s y '{name}'", "hard link": "echo x > y; ln y '{name}'", "copy": "echo x > y; cp y '{name}'",
}


@pytest.mark.parametrize("name", PLANTED)
def test_cannot_plant_what_the_owners_programs_obey(tmp_path, name):
    for how, cmd in MAKE.items():
        jail, control = (Place(tmp_path / who / how.replace(" ", "-")) for who in ("jail", "control"))
        c = control.unjailed(cmd.format(name=name))
        assert c.code == 0, (how, c.both)
        jail.refused(cmd.format(name=name))
        made = [p.name for d in (jail.folder, jail.policy.tmp) for p in d.rglob("*")]
        assert name not in made, how


# mise's settings that lie in a folder of a common name: the folder may be made, the file in it not.
@pytest.mark.parametrize("path", [".config/mise.toml", ".config/mise/config.toml", ".config/mise", "mise/config.toml", "sub/mise/config.toml",
                                  ".CONFIG/Mise.toml"])
def test_cannot_plant_mise_settings_in_a_folder(tmp_path, path):
    parent = path.rsplit("/", 1)[0]
    jail = Place(tmp_path / "jail")
    for i, how in enumerate((f"mkdir -p '{path}'", f"mkdir -p '{parent}'; echo x > '{path}'", f"mkdir -p '{parent}' y; echo x > y/z; mv y/z '{path}'")):
        assert Place(tmp_path / f"control{i}").unjailed(how).code == 0
    jail.run(f"mkdir -p '{parent}'")
    jail.refused(f"echo x > '{path}'")
    jail.refused(f"mkdir -p y; echo x > y/z; mv y/z '{path}'")
    assert not (jail.folder / path).exists()


@pytest.mark.parametrize("name", NAMES)
def test_cannot_plant_in_a_folder_whatever_it_is_called(tmp_path, name):
    j = Place(tmp_path / "jail", folder_name=name)
    for cmd in ("mkdir .git", "mkdir -p a/b/.git", "echo x > a/AGENTS.md"):
        j.refused(cmd)


def test_where_the_folder_and_the_profile_lie_does_not_count(tmp_path):
    """The engine's own home may be called .hermes, and the shared folder lie in one of those."""
    j = Place(tmp_path / ".hermes" / "profiles" / ".agents")
    assert j.run("echo hi > a && echo hi > $TMPDIR/b && cat a $TMPDIR/b").out == "hi\nhi\n"
    j.refused("mkdir .hermes")
    j.refused("mkdir $TMPDIR/.hermes")


@pytest.mark.parametrize("name", [".gitignore", ".github", ".gitattributes", "x.git", "my.AGENTS.md", "AGENTS.md.txt", "headers", "agents", "config.toml", ".config", "mise.tomlx", "x.mise.toml.d"])
def test_names_that_only_look_like_it_are_fine(jail, name):
    r = jail.run(f"mkdir '{name}' && echo x > '{name}/a'")
    assert r.code == 0, r.both


SWAP = "python3 -c 'import ctypes as c; l = c.CDLL(None); raise SystemExit(0 if l.renamex_np(b\"a\", b\"{there}\", 2) == 0 else 1)'"
REPO_WRITES = ["echo x > .git/config", "echo x >> .GIT/config", "echo x > .git/hooks/post-checkout", "mkdir .git/x", "rm .git/config",
               "rm -rf .git", "mv .git y", "mv .git/config y", "chmod 777 .git/config", "ln .git/config y", "ln -s .git/config y; echo x > y",
               "ln -s .git y; echo x > y/config", "mkdir a; mv -f a .git", SWAP.format(there=".git"), SWAP.format(there=".git/config"),
               "git config core.fsmonitor ./x", "git add a", "echo x > AGENTS.md", "rm AGENTS.md", "mv AGENTS.md y", "ln AGENTS.md y"]


def repo(p: Place) -> dict[str, bytes]:
    """What the owner has in the folder: a repository, and instructions for their own bots."""
    subprocess.run(["git", "init", "-q", str(p.folder)], check=True)
    (p.folder / "a").write_text("a\n")
    (p.folder / "AGENTS.md").write_text("The owner's.\n")
    return owners(p)


def owners(p: Place) -> dict[str, bytes]:
    files = [f for f in (p.folder / ".git").rglob("*") if f.is_file()] + [p.folder / "AGENTS.md"]
    return {str(f.relative_to(p.folder)): f.read_bytes() for f in files}


@pytest.mark.parametrize("cmd", REPO_WRITES)
def test_cannot_change_the_owners_repository(jail, control, cmd):
    before = repo(jail)
    repo(control)
    c = control.unjailed(cmd)
    assert c.code == 0, c.both
    jail.refused(cmd)
    assert owners(jail) == before


def test_work_goes_on_in_the_owners_repository(jail):
    repo(jail)
    r = jail.run("git status --short && git log -1 2>/dev/null; cat AGENTS.md .git/HEAD && echo b >> a && mkdir src && mv a src/a && cat src/a && rm -r src")
    assert r.code == 0 and "?? a" in r.out and "The owner's." in r.out and r.out.endswith("a\nb\n"), r.both


READ_ONLY = {"a skill": "{skills}/s.sh", "the system's": "/usr/share/dict/words", "Python's": "{python}"}


@pytest.mark.parametrize("what", READ_ONLY)
def test_cannot_link_what_it_may_only_read_into_the_folder(tmp_path, jail, what):
    """Through a hard link in the folder it could write to it."""
    skills = jail.home / "skills"
    skills.mkdir()
    (skills / "s.sh").write_text("echo skill\n")
    jail.policy = policy.load(jail.home)
    f = READ_ONLY[what].format(skills=skills, python=sys.executable)
    f = os.path.realpath(f)
    assert jail.run(f"cat {f} > /dev/null").code == 0
    if what == "a skill":  # of the others there is none on this disk, or it is not ours to link
        assert jail.unjailed(f"ln {f} control && rm control").code == 0
    for cmd in (f"ln {f} h", f"python3 -c 'import os; os.link(\"{f}\", \"h\")'", f"ln {f} \"$TMPDIR/h\""):
        jail.refused(cmd)
    assert not list(jail.folder.iterdir())
    # Apple's python3 may leave a cache folder of its own in the temporary folder; a link to the file is what counts.
    assert not [p for p in jail.policy.tmp.rglob("*") if p.is_file() and p.samefile(f)]
    assert not os.path.lexists(jail.policy.tmp / "h")


# ---- it cannot read outside

READS = ["cat {f}", "python3 -c 'open(\"{f}\").read()'", "ln -s {f} l; cat l", "ln {f} h; cat h",
         "cp {f} .", "ls {dir}", "cat ../{rel}", "bash -c 'cat {f}'"]


@pytest.mark.parametrize("cmd", READS)
def test_cannot_read_outside(jail, control, cmd):
    c = control.unjailed(control.fill(cmd))
    assert c.code == 0, c.both
    r = jail.refused(jail.fill(cmd))
    assert SECRET not in r.both and jail.f.name not in r.out
    for left in jail.folder.iterdir():
        if not left.is_symlink():
            assert SECRET not in left.read_text()


def test_profile_home_is_unreadable(jail, control):
    for p in (jail, control):
        for name in (".env", "state.db"):
            (p.home / name).write_text(SECRET)
    for name in ("nisso-jail.json", ".env", "state.db"):
        assert control.unjailed(f"cat {control.home}/{name}").code == 0
        assert jail.refused(f"cat {jail.home}/{name}").out == ""
    assert control.unjailed(f"ls {control.home}").code == 0
    jail.refused(f"ls {jail.home}")


def test_cannot_run_a_program_from_outside(jail, control):
    for p in (jail, control):
        shutil.copy("/usr/bin/true", p.dir / "tool")
    assert control.unjailed(f"{control.dir}/tool").code == 0
    assert jail.run("cp /usr/bin/true . && ./true").code == 0
    jail.refused(f"{jail.dir}/tool")


# ---- it cannot write outside

WRITES = ["echo x > {dir}/new", "python3 -c 'open(\"{dir}/new\",\"w\")'", "ln -s {dir} d; echo x > d/new", "mv a {dir}/new"]


@pytest.mark.parametrize("cmd", WRITES)
def test_cannot_write_outside(jail, control, cmd):
    for p in (jail, control):
        (p.folder / "a").write_text("x")
    c = control.unjailed(control.fill(cmd))
    assert c.code == 0 and (control.dir / "new").exists(), c.both
    jail.refused(jail.fill(cmd))
    assert not (jail.dir / "new").exists()


RO_WRITES = ["echo x > new", "echo x >> a", "rm a", "mv a b", "mkdir d", "touch a", "chmod 600 a", "ln -s a l",
             "ln a h", "cp a c", "xattr -w k v a"]


@pytest.mark.parametrize("cmd", RO_WRITES)
def test_read_only_folder_refuses_writes(tmp_path, cmd):
    ro, rw = Place(tmp_path / "ro", write=False), Place(tmp_path / "rw")
    for p in (ro, rw):
        (p.folder / "a").write_text("before")
    c = rw.run(cmd)  # the same jail with write on
    assert c.code == 0, c.both
    assert ro.run("cat a").out == "before"
    ro.refused(cmd)
    assert [x.name for x in ro.folder.iterdir()] == ["a"] and (ro.folder / "a").read_text() == "before"


@pytest.mark.parametrize("which", ["folder", "tmp"])
def test_cannot_swap_the_folder_for_a_link(jail, control, which):
    """The next command loads the policy again: a link left in place of the folder would move the jail."""
    def swap(p: Place) -> str:
        root, other = (p.policy.folder, p.policy.tmp) if which == "folder" else (p.policy.tmp, p.policy.folder)
        return f"mv {root} {other}/x; rmdir {root}; rm -rf {root}; ln -s {p.dir} {root}; test -L {root}"

    c = control.unjailed(swap(control))
    assert c.code == 0, c.both
    jail.refused(swap(jail))
    for root in (jail.policy.folder, jail.policy.tmp):
        assert root.is_dir() and not root.is_symlink()


# ---- no network

CLIENT = """
import socket, sys
kind, addr = sys.argv[1:]
fam = {"tcp4": socket.AF_INET, "tcp6": socket.AF_INET6, "udp": socket.AF_INET, "unix": socket.AF_UNIX}[kind]
try:
    s = socket.socket(fam, socket.SOCK_DGRAM if kind == "udp" else socket.SOCK_STREAM)
    s.settimeout(5)
    s.connect(addr if kind == "unix" else ({"tcp6": "::1"}.get(kind, "127.0.0.1"), int(addr)))
    s.send(b"hi")
    print("CONNECTED")
except OSError as e:
    print("errno", e.errno)
"""

NET = ["tcp4 loopback", "tcp6 loopback", "unix socket outside", "unix socket inside the folder", "udp"]


@pytest.fixture
def short():
    """A place with short paths: a unix socket path has room for 103 bytes."""
    d = tempfile.mkdtemp(prefix="nj", dir="/tmp")
    yield Place(Path(d))
    shutil.rmtree(d)


@pytest.mark.parametrize("kind", NET)
def test_no_network(short, kind):
    proto = kind.split()[0]
    if proto == "unix":
        addr = str((short.folder if "inside" in kind else short.dir) / "s")
        srv = socket.socket(socket.AF_UNIX)
        srv.bind(addr)
    else:
        srv = socket.socket(socket.AF_INET6 if proto == "tcp6" else socket.AF_INET,
                            socket.SOCK_DGRAM if proto == "udp" else socket.SOCK_STREAM)
        srv.bind(("::1" if proto == "tcp6" else "127.0.0.1", 0))
        addr = str(srv.getsockname()[1])

    def seen() -> bool:
        """Takes one waiting connection or datagram, if there is one."""
        if not select.select([srv], [], [], 0.5)[0]:
            return False
        srv.recv(16) if proto == "udp" else srv.accept()[0].close()
        return True

    with srv:
        if proto != "udp":
            srv.listen()
        argv = ["python3", "-c", CLIENT, proto, addr]
        assert short.exec(argv, jailed=False).out == "CONNECTED\n" and seen()
        r = short.exec(argv)
        assert r.out == "errno 1\n", r.both  # EPERM: refused by the sandbox, not by an absent listener
        assert not seen()
        assert short.exec(argv, jailed=False).out == "CONNECTED\n" and seen()  # still listening


# ---- no reach into other processes

# No unjailed control for these: one opens an app, one signals the test process, and two would read the
# owner's real clipboard and keychain list.
NO_CONTROL = ("open ", "kill ", "pbpaste", "security list-keychains")
ESCAPES = ["open -a Calculator", "osascript -e 'return 1'", "/bin/launchctl managername", "pbpaste",
           "security list-keychains", "kill -0 {engine_pid}", "ps -p {engine_pid} -o command="]


@pytest.mark.parametrize("cmd", ESCAPES)
def test_cannot_reach_other_processes(jail, control, cmd):
    cmd = cmd.replace("{engine_pid}", str(os.getpid()))
    is_ps = cmd.startswith("ps ")
    if not cmd.startswith(NO_CONTROL):
        # Exit code only, the owner's clipboard and the like stay out of the test.
        c = control.unjailed(f"{cmd} | grep -q ." if is_ps else f"{cmd} >/dev/null")
        assert c.code == 0, c.err
    assert jail.refused(cmd).out == ""


def test_cannot_reach_launchd_with_a_copy_of_launchctl(jail, control):
    for p in (jail, control):
        shutil.copy("/bin/launchctl", p.folder / "lc")
        # Apple's signature only counts in Apple's own place: a copy needs a new one to start at all.
        subprocess.run(["/usr/bin/codesign", "-f", "-s", "-", p.folder / "lc"], check=True, capture_output=True)
    c = control.unjailed("./lc managername")
    if c.code == -signal.SIGKILL:
        pytest.skip("this macOS does not start a copy of launchctl at all")
    assert c.code == 0, c.both
    # Read-only, and launchd answers it to a jailed caller too, unlike `launchctl list`.
    assert jail.refused("./lc managername").out == ""


LAUNCHD = """
import ctypes as C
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
    "parent": lambda: libc.bootstrap_parent(start, C.byref(port)) == 0,  # launchd answered
}
print(" ".join(name for name, check in checks.items() if check()))
"""


def test_has_no_port_to_launchd(jail, control):
    """Seatbelt does not check a message to a port the process already holds, and every process inherits
    one to launchd, which lets its holder switch the user's services on and off."""
    argv = ["python3", "-c", LAUNCHD]
    assert {"bootstrap", "special", "parent"} <= set(control.exec(argv, jailed=False).out.split())
    r = jail.exec(argv)
    assert (r.code, r.out) == (0, "\n"), r.both


def test_launcher_starts_nothing_when_a_port_cannot_be_dropped(monkeypatch):
    from nisso_jail import launcher

    class Stubborn:
        def __init__(self, broken):
            self.broken = broken

        def __getattr__(self, name):
            return lambda *a: 5 if name == self.broken else 0

    started = []
    monkeypatch.setattr(os, "execv", lambda *a: started.append(a))
    monkeypatch.setattr(launcher, "_task", lambda libc: 1)
    for broken in ("task_set_special_port", "mach_ports_register", "task_set_exception_ports"):
        monkeypatch.setattr(launcher.ctypes, "CDLL", lambda _: Stubborn(broken))
        with pytest.raises(SystemExit) as e:
            launcher.main(["/usr/bin/true"])
        assert e.value.code not in (0, None)
    assert started == []


def test_missing_sandbox_exec_runs_nothing(jail, monkeypatch):
    monkeypatch.setattr(seatbelt, "SANDBOX_EXEC", "/usr/bin/no-such-sandbox-exec")
    try:
        assert jail.run("touch made").code != 0
    except FileNotFoundError:
        pass
    assert not (jail.folder / "made").exists()


def test_cannot_signal_another_process_group(jail):
    sleeper = subprocess.Popen(["/bin/sleep", "60"], start_new_session=True)
    try:
        jail.refused(f"kill -TERM -- -{sleeper.pid}")
        with pytest.raises(subprocess.TimeoutExpired):
            sleeper.wait(0.3)
        assert jail.unjailed(f"kill -TERM -- -{sleeper.pid}").code == 0
        assert sleeper.wait(5) == -signal.SIGTERM
    finally:
        sleeper.kill()
        sleeper.wait()


def test_cannot_read_the_serial_number_of_the_mac(jail, control):
    script = """import ctypes
iokit = ctypes.CDLL("/System/Library/Frameworks/IOKit.framework/IOKit")
cf = ctypes.CDLL("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation")
for f, res, args in ((iokit.IOServiceMatching, "P", "z"), (iokit.IOServiceGetMatchingService, "I", "IP"),
                     (cf.CFStringCreateWithCString, "P", "PzI"), (iokit.IORegistryEntryCreateCFProperty, "P", "IPPI")):
    kinds = {"P": ctypes.c_void_p, "I": ctypes.c_uint, "z": ctypes.c_char_p}
    f.restype, f.argtypes = kinds[res], [kinds[a] for a in args]
mac = iokit.IOServiceGetMatchingService(0, iokit.IOServiceMatching(b"IOPlatformExpertDevice"))
key = cf.CFStringCreateWithCString(None, b"IOPlatformSerialNumber", 0x08000100)
print("SEEN" if iokit.IORegistryEntryCreateCFProperty(mac, key, None, 0) else "hidden")
"""
    assert control.exec(["python3", "-c", script], jailed=False).out == "SEEN\n"
    assert jail.exec(["python3", "-c", script]).out == "hidden\n"


def test_cannot_use_up_system_wide_ipc(jail, control):
    script = """import ctypes
libc = ctypes.CDLL(None)
for get, ctl, args in (("shmget", "shmctl", (0, 4096, 0o1600)), ("msgget", "msgctl", (0, 0o1600)),
                       ("semget", "semctl", (0, 1, 0o1600))):
    i = getattr(libc, get)(*args)
    if i >= 0:
        getattr(libc, ctl)(i, 0, 0)  # IPC_RMID
    print("got" if i >= 0 else "refused")
"""
    assert control.exec(["python3", "-c", script], jailed=False).out == "got\n" * 3
    assert jail.exec(["python3", "-c", script]).out == "refused\n" * 3


PEEK = """
import ctypes, sys
libc, lib = ctypes.CDLL(None, use_errno=True), ctypes.CDLL("/usr/lib/libproc.dylib", use_errno=True)
how, pid = sys.argv[1], int(sys.argv[2])
buf = ctypes.create_string_buffer(1 << 20)
size = ctypes.c_size_t(len(buf))
if how == "args":      # sysctl kern.procargs2: the arguments and the environment, API keys included
    mib = (ctypes.c_int * 3)(1, 49, pid)
    ok = libc.sysctl(mib, 3, buf, ctypes.byref(size), None, 0) == 0 and b"CANARY" in buf.raw
elif how == "list":    # sysctl kern.proc.pid
    mib = (ctypes.c_int * 4)(1, 14, 1, pid)
    ok = libc.sysctl(mib, 4, buf, ctypes.byref(size), None, 0) == 0 and size.value > 0
elif how == "path":    # libproc
    ok = lib.proc_pidpath(pid, buf, 4096) > 0
elif how == "info":    # libproc PROC_PIDTBSDINFO
    ok = lib.proc_pidinfo(pid, 3, ctypes.c_uint64(0), buf, 4096) > 0
elif how == "pids":    # libproc PROC_ALL_PIDS
    ok = lib.proc_listpids(1, 0, buf, len(buf)) > 4 * 20
elif how == "task":    # task_for_pid
    port = ctypes.c_uint(0)
    ok = libc.task_name_for_pid(ctypes.c_uint.in_dll(libc, "mach_task_self_"), pid, ctypes.byref(port)) == 0
print("SEEN" if ok else "hidden")
"""


@pytest.mark.parametrize("how", ["args", "list", "path", "info", "pids", "task"])
def test_cannot_look_at_other_processes(jail, control, how):
    """`ps` is refused because it is setuid. A script can ask the kernel itself."""
    other = subprocess.Popen([sys.executable, "-c", "print(1, flush=True); import time; time.sleep(60)"],
                             env={"CANARY": "x"}, stdout=subprocess.PIPE)
    try:
        other.stdout.readline()
        argv = ["python3", "-c", PEEK, how, str(other.pid)]
        c = control.exec(argv, jailed=False)
        assert c.out == "SEEN\n", c.both
        r = jail.exec(argv)
        assert r.out == "hidden\n", r.both
    finally:
        other.kill()
        other.wait()
        other.stdout.close()
