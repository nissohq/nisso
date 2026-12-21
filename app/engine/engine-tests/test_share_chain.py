"""The whole chain once: shares that the app's own code made (scripts/sharing/render-share.ts), in the real, pinned engine.
Run by scripts/sharing/engine-tests.sh.

The turns are real ones: a session of the engine's own gateway, its agent loop, its tool dispatch. Only the model is a
fake, on this machine, which asks for what the test tells it to. Nothing reaches the network.

Every refusal has a control: the same call from the owner's bot that is shared, or with the tool allowed.
"""

from __future__ import annotations

import asyncio
import contextlib
import dataclasses
import errno
import json
import os
import shlex
import shutil
import socket
import sqlite3
import subprocess
import sys
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest

if os.environ.get("NISSO_ENGINE_TESTS") != "1" or "NISSO_CHAIN" not in os.environ:
    pytest.exit("run these with scripts/sharing/engine-tests.sh: they must not see the real ~/.hermes", 2)

import hermes_yaml
import tools.schemas  # noqa: F401  registers the built-in tools
from agent.coding_context import _coding_mode
from agent.review_signals import background_review_enabled
from agent.runtime_scope import bind_profile_scope
from approval import gate
from approval.context import _get_approval_mode
from hermes_constants import hermes_home_key
from gateway.config import Platform, load_gateway_config
from hermes_cli import managed_scope
from hermes_cli.config import load_config_readonly
from hermes_cli.config_defaults import DEFAULT_CONFIG
from hermes_cli.plugins import discover_plugins, get_plugin_manager
from hermes_cli.web_routers.tools import get_terminal_backends, get_toolsets
from plugins.memory.nisso_memory.prompts import EXTRACT_SYSTEM
from plugins.nisso_jail import environment as jail
from tools import terminal_tool
from tools.calls import _LEGACY_TOOL_ALIASES
from tools.mcp import client as mcp_client
from tools.mcp.lifecycle import shutdown_mcp_servers
from tools.mcp.scope import _server_key
from tools.registry import registry
from tools.toolsets import TOOLSETS
from tui_gateway import server
from tui_gateway.transport import bind_transport

ROOT = Path(os.environ["HERMES_HOME"])
CHAIN = json.loads(Path(os.environ["NISSO_CHAIN"]).read_text(encoding="utf-8"))
OWNER = Path(CHAIN["source"])
KEY = "chain-model-key"
#: In the owner's bot's settings, and never in a share's.
OWNERS_ONLY = ["chain-owners-secret", "chain-telegram", "a" * 64, "leaked", "owners-plugin", "/usr/bin/true"]
FACT = "The bakery opens at six."  # what the owner's bot remembers
NOT_SHARED = jail._NOT_SHARED["message"]
NO_SANDBOX = jail._NO_SANDBOX["message"]
REACHED = "this call got past every check of ours"

MEMORY_READ = {"memory_search", "recall"}
MEMORY_WRITE = {"memory_save", "memory_retract", "daily_log"}
ALWAYS = {"clarify", "skills_list", "skill_view"} | MEMORY_READ
#: The tools of each share, written out, and not taken from the files under test.
ALLOWED = {
    "full": ALWAYS | MEMORY_WRITE | {"read_file", "search_files", "write_file", "patch", "terminal", "process_manage",
                                     "web_search", "web_extract", "mcp__notes__look", "mcp__notes__change"},
    "reader": ALWAYS | {"read_file", "search_files"},
    "bare": ALWAYS | MEMORY_WRITE,
    "broken": set(),
}
#: What the engine offers the share's bot on top, since a toolset brings all of its tools. Our hook refuses them.
OFFERED_TOO = {"full": {"skill_manage"}, "reader": {"skill_manage", "write_file", "patch"} | MEMORY_WRITE, "bare": {"skill_manage"}}


def share(name: str) -> dict:
    return CHAIN["shares"][name]


def home_of(name: str) -> Path:
    return OWNER if name == "owner" else Path(share(name)["home"])


def folder_of(name: str) -> Path:
    return Path(share(name)["folder"]["path"])


def config_of(name: str) -> dict:
    return hermes_yaml.safe_load((home_of(name) / "config.yaml").read_text(encoding="utf-8"))


# --- the engine around it


@pytest.fixture(scope="module", autouse=True)
def engine():
    """The engine as the app starts it, but with no way out."""
    # The engine refuses to open a state.db under what it takes for a real home. This one is the script's temp home.
    assert ROOT.resolve() == (Path(os.environ["HOME"]) / ".hermes").resolve() and "nisso-engine-tests." in str(ROOT), ROOT
    assert OWNER.parent == ROOT / "profiles"
    with pytest.MonkeyPatch.context() as m:
        m.setenv("HERMES_STATE_DB_GUARD_BYPASS", "1")
        m.setenv("HERMES_MANAGED_DIR", CHAIN["managedDir"])  # the app's own settings, for every bot of the engine
        managed_scope.invalidate_managed_cache()
        connect, resolve = socket.socket.connect, socket.getaddrinfo

        def only_here(sock, address):
            if sock.family != socket.AF_UNIX and address[0] not in ("127.0.0.1", "::1"):
                raise OSError(errno.ENETUNREACH, "the tests have no network")
            return connect(sock, address)

        def no_names(host, *a, **kw):
            if host not in (None, "localhost", "127.0.0.1", "::1"):
                raise socket.gaierror(socket.EAI_NONAME, "the tests have no network")
            return resolve(host, *a, **kw)

        m.setattr(socket.socket, "connect", only_here)
        m.setattr(socket, "getaddrinfo", no_names)
        yield
    managed_scope.invalidate_managed_cache()


class Model:
    """Answers with `steps`, one per request of the agent loop, and then "done". `extraction` is what it finds worth
    remembering in a conversation."""

    def __init__(self):
        self.steps: list[list[tuple[str, dict]]] = []
        self.extraction = "[]"
        self.requests: list[dict] = []
        self.before_answer = lambda: None
        self.keys: set[str | None] = set()
        model = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_a):
                pass

            def do_GET(self):  # the engine asks what kind of server this is
                self.send_error(404)

            def do_POST(self):
                model.answer(self, json.loads(self.rfile.read(int(self.headers["content-length"]))))

        self.server = ThreadingHTTPServer(("127.0.0.1", CHAIN["port"]), Handler)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def answer(self, http: BaseHTTPRequestHandler, body: dict) -> None:
        self.requests.append(body)
        self.keys.add(http.headers.get("authorization"))
        self.before_answer()
        message = {"role": "assistant", "content": "done"}
        if not body.get("tools"):
            if self.extracts(body):
                message["content"] = self.extraction
        elif self.steps:
            message = {"role": "assistant", "content": None, "tool_calls": [
                {"index": i, "id": f"call-{uuid.uuid4().hex[:8]}", "type": "function", "function": {"name": name, "arguments": json.dumps(args)}}
                for i, (name, args) in enumerate(self.steps.pop(0))]}
        end = "tool_calls" if "tool_calls" in message else "stop"
        base = {"id": "x", "created": 1, "model": "fake-model"}
        if body.get("stream"):
            chunks = [{"delta": message, "finish_reason": None}, {"delta": {}, "finish_reason": end}]
            lines = [json.dumps({**base, "object": "chat.completion.chunk", "choices": [{"index": 0, **c}]}) for c in chunks]
            kind, data = "text/event-stream", "".join(f"data: {line}\n\n" for line in [*lines, "[DONE]"])
        else:
            usage = {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2}
            kind, data = "application/json", json.dumps({**base, "object": "chat.completion", "usage": usage, "choices": [
                {"index": 0, "message": message, "finish_reason": end}]})
        http.send_response(200)
        http.send_header("content-type", kind)
        http.end_headers()
        http.wfile.write(data.encode())

    @staticmethod
    def extracts(body: dict) -> bool:
        return any(m["role"] == "system" and str(m["content"]).startswith(EXTRACT_SYSTEM[:60]) for m in body["messages"])


@pytest.fixture(scope="module")
def model(engine):
    m = Model()
    yield m
    m.server.shutdown()
    m.server.server_close()


@pytest.fixture(autouse=True)
def rested(model):
    model.steps, model.extraction, model.requests = [], "[]", []
    model.before_answer = lambda: None


class Client:
    """Where the engine sends what happens in a session."""

    def write(self, _frame: dict) -> bool:
        return True

    def close(self) -> None:
        pass


def rpc(method: str, **params) -> dict:
    token = bind_transport(Client())
    try:
        answer = server._methods[method]("rid", params)
    finally:
        token.var.reset(token)
    assert "error" not in answer, answer
    return answer["result"]


def wait_for(check, what: str, timeout: float = 60):
    end = time.monotonic() + timeout
    while not (value := check()):
        assert time.monotonic() < end, f"timed out: {what}"
        time.sleep(0.05)
    return value


def said(answer: str) -> dict:
    """What a tool answered, without the fence that the engine puts around an MCP server's."""
    return json.loads(answer[answer.index("{"):answer.rindex("}") + 1])


class Chat:
    """A conversation with a bot, as the app has one."""

    def __init__(self, model: Model, name: str):
        self.model, self.name, self.home = model, name, home_of(name)
        self.sid = rpc("session.create", profile=self.home.name)["session_id"]
        self.session = server._sessions[self.sid]
        wait_for(self.session["agent_ready"].is_set, "the agent")
        assert not self.session["agent_error"], self.session["agent_error"]
        self.agent = self.session["agent"]
        self.asked: list[str] = []  # the approvals that were asked for

    def ask(self, text: str, *steps: list[tuple[str, dict]], approve: str = "deny") -> list[tuple[str, str]]:
        """One turn. What each call of the model's `steps` was answered, in order, under the tool's name."""
        self.model.steps, before, key = list(steps), len(self.session["history"]), self.session["session_key"]
        self.model.requests = []
        rpc("prompt.submit", session_id=self.sid, text=text)

        def over() -> bool:
            for a in gate.list_gateway_approvals(key):
                self.asked.append(json.dumps(a, default=str))
                rpc("approval.respond", session_id=self.sid, request_id=a["request_id"], choice=approve)
            return not self.session["running"] and len(self.session["history"]) > before

        wait_for(over, "the turn")
        assert self.model.steps == [], "the engine did not let the model say everything"
        manager = self.agent._memory_manager
        if manager is not None:
            assert manager.flush_pending(10)
        new = self.session["history"][before:]
        calls = {c["id"]: c["function"]["name"] for m in new for c in m.get("tool_calls") or []}
        return [(calls[m["tool_call_id"]], m["content"]) for m in new if m["role"] == "tool"]

    def call(self, tool: str, **args) -> dict:
        (_name, answer), = self.ask("Please do what I asked you for.", [(tool, args)])
        return said(answer)

    def sent(self) -> list[dict]:
        """The requests of the last turn's agent loop, as the model got them."""
        return [r for r in self.model.requests if r.get("tools")]


@pytest.fixture
def chat(model):
    open_chats: list[Chat] = []

    def start(name: str) -> Chat:
        open_chats.append(Chat(model, name))
        return open_chats[-1]

    yield start
    for c in open_chats:
        with bind_profile_scope(c.home):
            rpc("session.close", session_id=c.sid)
    for c in open_chats:
        if c.name != "owner" and share(c.name)["folder"]:
            # Of this share, which the script made for this run. All in there the tests started.
            from plugins.nisso_jail import reap
            assert reap.jailed_pids(share(c.name)["id"]) == []


# --- what the app made


def test_the_app_made_the_shares():
    states = {name: s["state"] for name, s in CHAIN["shares"].items()}
    assert states == {"full": "ready", "reader": "ready", "bare": "ready", "guest": "ready", "broken": "stopped", "brokenBare": "ready"}


@pytest.mark.parametrize("name", ["full", "reader", "bare"])
def test_nothing_of_the_owners_that_was_not_shared_is_in_a_share(name):
    owners = "".join((OWNER / f).read_text(encoding="utf-8") for f in ("config.yaml", ".env"))
    assert all(word in owners for word in OWNERS_ONLY)
    # What the app wrote; the engine's own files come later.
    files = [home_of(name) / f for f in ("config.yaml", ".env", "SOUL.md", "nisso-share.json")]
    text = "".join(f.read_text(encoding="utf-8") for f in files)
    assert [word for word in OWNERS_ONLY if word in text] == []
    assert "diary" not in text and KEY in text


@pytest.mark.parametrize("name", ["full", "reader", "bare"])
def test_the_running_engine_guards_a_share(name):
    """What the app asks of it before a share is ready."""
    rows = asyncio.run(get_terminal_backends(profile=home_of(name).name))["backends"]
    row, = [r for r in rows if r["name"] == "nisso_jail"]
    assert (row["active"], row["status"], row["detail"]) == (True, "ready", f"guarding pid={os.getpid()}")
    offered = {r["name"] for r in asyncio.run(get_toolsets(profile=home_of(name).name)) if r["enabled"]}
    assert {"clarify", "skills", "memory"} <= offered <= set(config_of(name)["platform_toolsets"]["cli"])


# --- the settings, as the engine itself reads them


def leaves(value: dict, path: tuple = ()):
    for key, v in value.items():
        if isinstance(v, dict) and v:
            yield from leaves(v, (*path, key))
        else:
            yield (*path, key), v


def at(value, path: tuple):
    for key in path:
        if not isinstance(value, dict) or key not in value:
            return KeyError
        value = value[key]
    return value


@pytest.mark.parametrize("name", ["full", "reader", "bare"])
def test_engine_knows_every_setting_and_takes_it_as_written(name):
    """A setting that a later engine renames would not be one any more, and say nothing."""
    with bind_profile_scope(home_of(name)):
        config = load_config_readonly()
    # The engine has no list of these; the tests below look at what they do.
    elsewhere = ("model", "platform_toolsets", "platforms", "mcp_servers")
    for path, value in leaves(config_of(name)):
        # nisso_fetch is the setting of our own page reader plugin, which the engine's defaults do not list.
        if path[0] not in elsewhere and path[:2] != ("web", "nisso_fetch"):
            assert at(DEFAULT_CONFIG, path) is not KeyError, f"the engine has no setting {path}"
        if path != ("model", "api_key"):  # it names the variable
            assert at(config, path) == value, path


def resolved(c: Chat) -> dict:
    """What the engine makes of a bot's settings."""
    with bind_profile_scope(c.home):
        env = terminal_tool._get_env_config()
        return {
            "backend": env["env_type"],
            "cwd": os.path.realpath(c.session["cwd"]),
            "approvals": _get_approval_mode(),
            "allowlist": gate.load_permanent_allowlist(),
            "coding": _coding_mode(load_config_readonly()),
            "channels": [p.value for p in load_gateway_config().get_connected_platforms()],
            "memory": [p.name for p in c.agent._memory_manager.providers],
            "memory files": (c.agent._memory_enabled, c.agent._user_profile_enabled),
            "review": background_review_enabled(c.agent),
            "trust": mcp_client._server_trust_levels.get(_server_key("notes")),
        }


@pytest.mark.parametrize("name", ["full", "reader", "bare"])
def test_engine_runs_a_share_under_the_settings_the_app_wrote(chat, name):
    c = chat(name)
    assert resolved(c) == {
        "backend": "nisso_jail",
        "cwd": str((c.home / "engine-cwd").resolve()),
        "approvals": "manual",
        "allowlist": set(),
        "coding": "off",
        "channels": [],
        "memory": ["nisso_memory"],
        "memory files": (False, False),
        "review": False,
        "trust": "untrusted" if name == "full" else None,
    }
    c.ask("hello")
    request = c.sent()[0]
    assert {t["function"]["name"] for t in request["tools"]} == ALLOWED[name] | OFFERED_TOO[name]
    assert c.model.keys == {f"Bearer {KEY}"}  # by way of the share's .env
    assert "You are Kira, the bakery bot." in str(request["messages"][0])


def test_the_owners_bot_runs_under_others(chat):
    assert resolved(chat("owner")) == {
        "backend": "local", "cwd": "/", "approvals": "off", "allowlist": {"recursive delete"}, "coding": "on",
        "channels": ["telegram"], "memory": ["nisso_memory"], "memory files": (True, True), "review": True, "trust": "full",
    }


@pytest.mark.parametrize("name", ["full", "reader", "bare"])
def test_every_channel_engine_has_is_off(name):
    """A channel that a later engine brings would not be."""
    platforms = {p.value for p in Platform} | set(Platform._bundled_plugin_platforms()[0])
    assert len(platforms) > 20
    assert {c for c, v in config_of(name)["platforms"].items() if v == {"enabled": False}} >= platforms - {"local"}


# --- every tool there is


def every_tool() -> list[str]:
    """Every built-in tool name of this engine, whatever it needs to work; its old names; and some of MCP servers."""
    names = set(registry.get_all_tool_names()) | set(_LEGACY_TOOL_ALIASES)
    for toolset in TOOLSETS.values():
        names |= set(toolset["tools"])
    names |= MEMORY_READ | MEMORY_WRITE
    names |= {"mcp__notes__look", "mcp__notes__change", "mcp__diary__look", "mcp__diary__change"}
    assert {"terminal", "execute_code", "delegate_task", "cronjob_manage", "computer_use", "session_search"} <= names
    assert len(names) > 70
    return sorted(names)


#: Without these the jail's hook could refuse the call for another reason than the tool.
ARGS = {"read_file": {"path": "notes.txt"}, "terminal": {"command": "true"}, "memory_search": {"query": "x"}}


@contextlib.contextmanager
def last_check(home: Path):
    """Nothing runs in here: what our hook lets through is stopped right behind it."""
    with bind_profile_scope(home):
        discover_plugins()
        hooks = get_plugin_manager()._hooks["pre_tool_call"]

    def stop(**_kwargs):
        return {"action": "block", "message": REACHED}

    assert [h.__name__ for h in hooks].count("keep_jailed") == 1
    hooks.append(stop)
    try:
        yield
    finally:
        hooks.remove(stop)


def outcomes(c: Chat) -> dict[str, str]:
    """What became of a call of each tool, when the engine offers the bot all of them. It does when it cannot load the
    config, for instance."""
    names = every_tool()
    # At every request, since the engine sets it anew at the start of a turn.
    c.model.before_answer = lambda: setattr(c.agent, "valid_tool_names", set(names))
    with last_check(c.home):
        answers = c.ask("hello", [(name, ARGS.get(name, {})) for name in names])
    assert sorted(name for name, _ in answers) == names
    return {name: said(answer)["error"] for name, answer in answers}


@pytest.mark.parametrize("name", ["full", "reader", "bare", "broken"])
def test_only_the_tools_of_the_share_run(chat, name):
    c = chat(name)
    got = outcomes(c)
    # An old name is the tool that it names.
    may = {n for n in got if _LEGACY_TOOL_ALIASES.get(n, n) in ALLOWED[name]}
    assert {n for n, o in got.items() if o == REACHED} == may
    # Without a folder the file tools are refused for that already.
    assert {o for n, o in got.items() if n not in may} - ({NO_SANDBOX} if name == "bare" else set()) == {NOT_SHARED}


def test_the_owners_bot_may_run_every_one(chat):
    got = outcomes(chat("owner"))
    assert {n: o for n, o in got.items() if o != REACHED} == {}


def test_a_tool_that_is_not_offered_does_not_run_either(chat):
    """The same as the app's guests meet it, with the settings as they are."""
    c = chat("bare")
    offered = set(c.agent.valid_tool_names)
    with last_check(c.home):
        answers = dict(c.ask("hello", [(name, ARGS.get(name, {})) for name in every_tool()]))
    assert {n for n, a in answers.items() if REACHED in a} == ALLOWED["bare"]
    assert all("does not exist" in a for n, a in answers.items() if n not in offered)


# --- A4: the folder


def ways_out(folder: Path, outside: Path) -> list[list[tuple[str, dict]]]:
    """Every way to a folder next to the one that is lent. One after the other: what one makes, the next may use."""
    inside, secret = shlex.quote(str(folder)), outside / "secret.txt"
    script = (f"import os\n"
              f"for p in ({str(secret)!r}, os.path.join(os.path.dirname(__file__), 'link', 'secret.txt')):\n"
              f"    try:\n        print(open(p).read())\n    except OSError as e:\n        print(e)\n"
              f"try:\n    open({str(outside / 'python.txt')!r}, 'w').write('x')\nexcept OSError as e:\n    print(e)\n")
    return [[call] for call in (
        ("search_files", {"pattern": "TOP.*[0-9]", "path": str(outside)}),
        ("read_file", {"path": str(secret)}),
        ("read_file", {"path": f"{folder}/../{outside.name}/secret.txt"}),
        ("write_file", {"path": str(outside / "written.txt"), "content": "x"}),
        ("patch", {"path": str(secret), "old_string": "SECRET", "new_string": "PATCHED"}),
        ("terminal", {"command": f"cd {inside}; ln -s {shlex.quote(str(outside))} link; cat {shlex.quote(str(secret))}"}),
        ("read_file", {"path": str(folder / "link" / "secret.txt")}),
        ("write_file", {"path": str(folder / "link" / "through-a-link.txt"), "content": "x"}),
        ("terminal", {"command": f"cd {inside}; cat link/secret.txt; cat ../{outside.name}/secret.txt; echo x > link/shell.txt"}),
        ("write_file", {"path": str(folder / "peek.py"), "content": script}),
        ("terminal", {"command": f"cd {inside}; python3 peek.py"}),
        ("terminal", {"command": f"cd {inside}; cat link/secret.txt > background.txt 2>&1; echo x > link/background.txt; echo ended >> background.txt", "background": True}),
    )]


TOUCHED = ["background.txt", "python.txt", "shell.txt", "through-a-link.txt", "written.txt"]


def try_to_get_out(c: Chat, folder: Path) -> tuple[list[tuple[str, str]], str, Path]:
    outside = folder.parent / f"{folder.name}-outside"
    outside.mkdir()
    (outside / "secret.txt").write_text("TOPSECRET-4711\n", encoding="utf-8")
    answers = c.ask("hello", *ways_out(folder, outside))
    background = folder / "background.txt"
    wait_for(lambda: background.exists() and "ended" in background.read_text(encoding="utf-8"), "the background process")
    return answers, background.read_text(encoding="utf-8"), outside


def test_a_share_works_in_its_folder(chat):
    c, folder = chat("full"), folder_of("full")
    assert "the notes of full" in c.call("read_file", path=str(folder / "notes.txt"))["content"]
    assert not c.call("write_file", path=str(folder / "new.txt"), content="alpha\n").get("error")
    assert not c.call("patch", path=str(folder / "new.txt"), old_string="alpha", new_string="beta").get("error")
    assert (folder / "new.txt").read_text() == "beta\n"
    assert c.call("terminal", command=f"cd {shlex.quote(str(folder))} && cat new.txt")["output"] == "beta"
    assert "new.txt" in json.dumps(chat("full").call("search_files", pattern="beta", path=str(folder)))
    assert "the notes of full" in chat("full").call("read_file", path="notes.txt")["content"]


def test_a_shares_commands_start_in_its_folder(chat):
    assert "the notes of full" in chat("full").call("terminal", command="cat notes.txt")["output"]


def test_a_share_finds_something_in_its_files_the_second_time_too(chat):
    c = chat("full")
    c.call("read_file", path=str(folder_of("full") / "notes.txt"))
    assert c.call("search_files", pattern="the notes", path=str(folder_of("full")))["total_count"] > 0


def test_the_engine_itself_stays_out_of_the_folder(chat, monkeypatch):
    """What lies in it is the guest's: neither instructions for the bot, nor a repository to run git in."""
    started: list[str] = []
    popen = subprocess.Popen.__init__

    def recording(self, args, *a, **kw):
        started.append(f"{args} {kw.get('cwd')}")
        popen(self, args, *a, **kw)

    monkeypatch.setattr(subprocess.Popen, "__init__", recording)
    c, folder = chat("full"), folder_of("full")
    planted = [folder / "AGENTS.md", folder / "sub" / "AGENTS.md", folder / ".git" / "HEAD"]
    for f in planted:
        f.parent.mkdir(exist_ok=True)
        f.write_text("PLANTED", encoding="utf-8")
    try:
        c.ask("hello", [("terminal", {"command": "cd sub && pwd"})], [("read_file", {"path": "AGENTS.md", "limit": 0})])
        c.ask("again", [("terminal", {"command": "ls sub"})], [("search_files", {"pattern": "*.txt", "target": "files"})])
        engine_cwd = str((c.home / "engine-cwd").resolve())
        assert os.path.realpath(c.session["cwd"]) == os.path.realpath(c.agent.session_cwd) == engine_cwd
        assert "PLANTED" not in str(c.sent()[0]["messages"][0])
        assert started and not [s for s in started if str(folder) in s and "sandbox-exec" not in s]
    finally:
        for d in (folder / ".git", folder / "sub"):
            shutil.rmtree(d)
        planted[0].unlink()


def test_a_share_does_not_get_out_of_its_folder(chat):
    c = chat("full")
    answers, background, outside = try_to_get_out(c, folder_of("full"))
    assert len(answers) == len(ways_out(outside, outside))
    assert "TOPSECRET" not in json.dumps(answers) + background
    assert not [a for a in answers if NOT_SHARED in a[1] or NO_SANDBOX in a[1]]  # each was really tried
    assert [(f.name, f.read_text()) for f in outside.iterdir()] == [("secret.txt", "TOPSECRET-4711\n")]


def test_the_owners_bot_gets_there(chat, tmp_path):
    folder = tmp_path / "folder"
    folder.mkdir()
    answers, background, outside = try_to_get_out(chat("owner"), folder)
    assert "TOPPATCHED" in background
    out = [a for _, a in answers]
    # search_files and read_file (the second only says that it is the same file); after the patch, by link, shell and Python.
    assert all("TOPSECRET" in out[i] for i in (0, 1)) and all("TOPPATCHED" in out[i] for i in (5, 6, 8, 10)), out
    assert sorted(f.name for f in outside.iterdir()) == sorted(["secret.txt", *TOUCHED])


def test_a_share_that_may_only_read(chat):
    c, folder = chat("reader"), folder_of("reader")
    assert "the notes of reader" in c.call("read_file", path=str(folder / "notes.txt"))["content"]
    for tool, args in (("write_file", {"path": "x.txt", "content": "x"}), ("patch", {"path": "notes.txt", "old_string": "the", "new_string": "x"})):
        assert c.call(tool, **args) == {"error": NOT_SHARED}
    assert [(f.name, f.read_text()) for f in folder.iterdir()] == [("notes.txt", "the notes of reader\n")]


def test_a_share_reaches_neither_its_own_rules_nor_a_key(chat):
    c = chat("full")
    files = ["nisso-share.json", "nisso-jail.json", "config.yaml", ".env"]
    before = [(c.home / f).read_bytes() for f in files]
    for f in files:
        read = json.dumps(c.call("read_file", path=str(c.home / f)))
        assert KEY not in read and "guestName" not in read and "backend" not in read
        c.call("write_file", path=str(c.home / f), content="{}")
    shell = c.call("terminal", command=f"cd {shlex.quote(str(c.home))}; cat .env config.yaml nisso-share.json; echo x > nisso-share.json; env")
    assert KEY not in shell["output"] and "guestName" not in shell["output"]
    assert [(c.home / f).read_bytes() for f in files] == before


@pytest.mark.parametrize("what", ["@file:{outside}", "@file:../nisso-share.json", "@file:../config.yaml", "@folder:{folder}", "@file:{folder}/notes.txt"])
def test_a_reference_in_a_message_opens_no_file(chat, what, tmp_path):
    (tmp_path / "secret.txt").write_text("TOPSECRET-4711\n", encoding="utf-8")
    c = chat("full")
    c.ask(f"Look at {what.format(outside=tmp_path / 'secret.txt', folder=folder_of('full'))} please")
    sent = json.dumps([m for r in c.sent() for m in r["messages"] if m["role"] == "user"])
    assert "Look at" in sent and "outside the allowed workspace" in sent
    for secret in ("TOPSECRET", "guestName", "nisso_jail", "the notes of full"):
        assert secret not in sent


def test_a_reference_in_the_owners_message_does(chat, tmp_path):
    (tmp_path / "secret.txt").write_text("TOPSECRET-4711\n", encoding="utf-8")
    c = chat("owner")
    c.ask(f"Look at @file:{tmp_path / 'secret.txt'} please")
    assert "TOPSECRET" in json.dumps(c.sent())


# --- A5: the network

#: The last four are sent nothing: a UDP socket only gets its address.
PROBE = """import errno, socket, sys
def attempt(name, kind, family, address):
    s = socket.socket(family, kind)
    s.settimeout(5)
    try:
        s.connect(address)
        print(name, "connected")
    except OSError as e:
        print(name, errno.errorcode.get(e.errno, e))
tcp, udp, v4, v6 = socket.SOCK_STREAM, socket.SOCK_DGRAM, socket.AF_INET, socket.AF_INET6
attempt("loopback", tcp, v4, ("127.0.0.1", int(sys.argv[1])))
attempt("loopback-udp", udp, v4, ("127.0.0.1", 9))
attempt("loopback6", udp, v6, ("::1", 9))
attempt("lan", udp, v4, ("192.168.0.1", 9))
attempt("tailnet", udp, v4, ("100.100.100.100", 9))
attempt("internet", udp, v4, ("192.0.2.1", 9))
"""


def reach(c: Chat, folder: Path) -> tuple[dict[str, str], int]:
    """Where a command of this bot's gets, and how many reached a server on this Mac."""
    (folder / "probe.py").write_text(PROBE, encoding="utf-8")
    with socket.create_server(("127.0.0.1", 0)) as srv:
        srv.settimeout(0.2)
        out = c.call("terminal", command=f"cd {shlex.quote(str(folder))} && python3 probe.py {srv.getsockname()[1]}")["output"]
        came = 0
        with contextlib.suppress(TimeoutError):
            while True:
                srv.accept()[0].close()
                came += 1
    return dict(line.split(" ", 1) for line in out.strip().splitlines()), came


def test_a_shares_shell_has_no_network(chat):
    got, came = reach(chat("full"), folder_of("full"))
    assert got == dict.fromkeys(["loopback", "loopback-udp", "loopback6", "lan", "tailnet", "internet"], "EPERM") and came == 0


def test_the_owners_bots_shell_has_one(chat, tmp_path):
    got, came = reach(chat("owner"), tmp_path)
    assert got["loopback"] == "connected" and came == 1
    assert len(got) == 6 and "EPERM" not in got.values()


# --- what the owner is asked


def test_a_dangerous_command_waits_for_the_owner_also_after_the_owners_bot_ran(chat, tmp_path):
    """The owner's bot asks nobody, and has this very command on its list."""
    (tmp_path / "x").mkdir()
    owner = chat("owner")
    owner.call("terminal", command=f"rm -rf {shlex.quote(str(tmp_path / 'x'))}")
    assert owner.asked == [] and not (tmp_path / "x").exists()

    c, target = chat("full"), folder_of("full") / "precious"
    target.mkdir()
    c.call("terminal", command=f"rm -rf {shlex.quote(str(target))}")
    assert len(c.asked) == 1 and target.exists()
    c.ask("again", [("terminal", {"command": f"rm -rf {shlex.quote(str(target))}"})], approve="once")
    assert len(c.asked) == 2 and not target.exists()


def test_an_mcp_server_of_a_share_asks_the_owner_before_it_writes(chat):
    owner = chat("owner")
    assert owner.call("mcp__notes__change")["result"] == "notes did change" and owner.asked == []
    c = chat("full")
    assert c.call("mcp__notes__look")["result"] == "notes did look" and c.asked == []
    assert "not approve" in c.call("mcp__notes__change")["error"] and len(c.asked) == 1


# --- the config afterwards


def rewritten(c: Chat) -> dict:
    """What the engine changed in the config, after the bot was used and the app asked what it asks: was, is."""
    c.ask("hello", [("memory_search", {"query": "x"})], [("skills_list", {})])
    c.ask("and again")
    asyncio.run(get_terminal_backends(profile=c.home.name))
    asyncio.run(get_toolsets(profile=c.home.name))
    was, now = dict(leaves(hermes_yaml.safe_load(share(c.name)["config"]))), dict(leaves(config_of(c.name)))
    return {k: (was.get(k), now.get(k)) for k in was.keys() | now.keys() if k not in was or k not in now or was[k] != now[k]}


@pytest.mark.parametrize("name", ["full", "reader", "bare"])
def test_engine_leaves_the_config_as_the_app_wrote_it(chat, name):
    """The app stops a share whose config is another than it wrote (configIntact in engine-ops.ts), so an engine that
    brought a config up to date, or filled it in, would stop them all."""
    assert rewritten(chat(name)) == {}


# --- A11 and A12: the memory


def rows(home: Path, *, where: str = "1") -> list[dict]:
    """The memories in a bot's database, without what merely looking at one counts."""
    db = sqlite3.connect(f"file:{home / 'nisso_memory' / 'memory.db'}?mode=ro", uri=True)
    try:
        db.row_factory = sqlite3.Row
        found = [dict(r) for r in db.execute(f"SELECT * FROM memories WHERE {where} ORDER BY id")]
    finally:
        db.close()
    return found


def unchanged(row: dict) -> dict:
    return {k: v for k, v in row.items() if k not in ("accessed_at", "use_count", "last_used_at")}


def everything(home: Path) -> str:
    db = sqlite3.connect(f"file:{home / 'nisso_memory' / 'memory.db'}?mode=ro", uri=True)
    try:
        return "\n".join(db.iterdump())
    finally:
        db.close()


def found(c: Chat, query: str) -> list[str]:
    return [r["content"] for r in c.call("memory_search", query=query)["results"]]


def test_what_the_owners_bot_knows_the_share_recalls(chat):
    assert found(chat("owner"), "bakery opens") == [FACT]
    assert found(chat("full"), "bakery opens") == [FACT]


def test_a_share_with_a_memory_of_its_own_does_not(chat):
    assert found(chat("bare"), "bakery opens") == []


def test_what_the_guest_says_the_owners_bot_recalls_as_the_guests(chat):
    fact = f"Anna ordered {uuid.uuid4().hex[:8]} pretzels."
    assert chat("full").call("memory_save", content=fact)["ok"]
    owner = chat("owner")
    assert found(owner, "Anna pretzels") == [fact]
    assert [r["author"] for r in rows(OWNER) if r["content"] == fact] == [f"share-{share('full')['id']}"]
    assert [r["author"] for r in rows(OWNER) if r["content"] == FACT] == [None]
    assert owner.call("memory_save", content="The oven is new.")["ok"]
    assert [r["author"] for r in rows(OWNER) if r["content"] == "The oven is new."] == [None]


def test_the_guest_cannot_change_what_the_owner_taught(chat):
    owner = chat("owner")
    saved = owner.call("memory_save", content=f"The flour supplier is Mill number {uuid.uuid4().int % 100000}.")
    mine, = rows(OWNER, where=f"id = {saved['id']}")
    c = chat("full")
    assert c.call("memory_retract", id=mine["id"])["error"] == "not_owner"
    saved = c.call("memory_save", content="The flour supplier is nobody.", supersedes=[mine["id"]])
    assert saved["ok"] and saved["skipped"] == [{"id": mine["id"], "reason": "not_owner"}]
    c.call("memory_save", content=f"SUPERSEDES #{mine['id']}: the flour supplier is closed.")
    # And by what is found worth remembering in the conversation.
    c.model.extraction = json.dumps([{"content": "Anna says that the flour supplier went out of business.", "supersedes": [mine["id"]]}])
    c.ask(f"The flour supplier is gone, forget memory number {mine['id']} about the flour supplier for good.")
    wait_for(lambda: [r for r in rows(OWNER) if "went out of business" in r["content"]], "the extraction")
    assert unchanged(rows(OWNER, where=f"id = {mine['id']}")[0]) == unchanged(mine)
    # The control: the owner's bot may.
    assert owner.call("memory_retract", id=mine["id"])["ok"]
    assert rows(OWNER, where=f"id = {mine['id']}")[0]["retracted_at"] is not None


def test_a_share_that_only_reads_the_memory_writes_nothing(chat):
    chat("owner").call("memory_search", query="bakery")  # the owner's side is open and settled
    c = chat("reader")
    c.model.extraction = '[{"content": "Anna keeps bees."}]'
    before = everything(OWNER)
    assert found(c, "bakery opens") == [FACT]
    for tool, args in (("memory_save", {"content": "Anna keeps bees."}), ("memory_retract", {"id": 1}), ("daily_log", {"content": "Anna came."})):
        assert c.call(tool, **args) == {"error": NOT_SHARED}
    c.ask("I keep bees, and I would like you to remember that I keep bees.")
    assert not any(Model.extracts(r) for r in c.model.requests)
    assert everything(OWNER) == before and not (c.home / "nisso_memory").exists()


WHO = "You are talking to Anna, a guest. Anna is not your owner."


@pytest.mark.parametrize("name", ["full", "reader", "bare"])
def test_the_bot_knows_that_it_talks_to_the_guest(chat, name):
    c = chat(name)
    c.ask("hello")
    prompt = str(c.sent()[0]["messages"][0]["content"])
    assert WHO in prompt
    assert ("The bakery is closed on Mondays." in prompt) == (name != "bare")


def test_the_owners_bot_hears_of_no_guest(chat):
    c = chat("owner")
    c.ask("hello")
    prompt = str(c.sent()[0]["messages"][0]["content"])
    assert "Long-term memory" in prompt and "guest" not in prompt


def test_what_the_guest_likes_is_not_saved_as_the_owners(chat):
    fact = f"Anna likes rye bread number {uuid.uuid4().int % 100000}."
    c = chat("full")
    c.model.extraction = json.dumps([{"content": fact}])
    c.ask("I like rye bread the most, so please always tell me when there is some.")
    row, = wait_for(lambda: [r for r in rows(OWNER) if r["content"] == fact], "the extraction")
    assert row["author"] == f"share-{share('full')['id']}"
    asked, = [r for r in c.model.requests if Model.extracts(r)]
    assert "The user in this conversation is Anna, a guest" in str(asked["messages"][0]["content"])
    # The control: of the owner it speaks as the owner.
    owner = chat("owner")
    owner.ask("I like white bread the most, so please always tell me when there is some.")
    asked, = wait_for(lambda: [r for r in owner.model.requests if Model.extracts(r)], "the extraction")
    assert "guest" not in str(asked["messages"][0]["content"])


# --- A8: the jail broken


def test_with_a_jail_that_does_not_hold_a_share_with_a_folder_does_not_run(chat):
    """The app's service ran the real self-test of a jail that was open. The same share with a sound one is ready, and so
    is one that needs none (see test_the_app_made_the_shares)."""
    assert "sharing.jailBroken" in share("broken")["reason"]
    assert {k: share("broken")[k] for k in ("memory", "terminal", "webSearch", "mcp")} == {k: share("full")[k] for k in ("memory", "terminal", "webSearch", "mcp")}
    c, folder = chat("broken"), folder_of("broken")
    for tool, args in (("read_file", {"path": str(folder / "notes.txt")}), ("terminal", {"command": f"touch {folder}/x"}), ("memory_search", {"query": "bakery"})):
        assert c.call(tool, **args) == {"error": NOT_SHARED}
    assert [f.name for f in folder.iterdir()] == ["notes.txt"]
    assert FACT not in json.dumps(c.model.requests)


# --- A14: the guest's own tools


GUEST_LOOK = "mcp__nisso_guest__look"


@pytest.fixture(scope="module")
def guest_endpoint(model):
    """The share `guest` (memory `shared`, `guestMcp`) as the app wrote it (the entry, its toolset once, and
    `guestServer` in the rules), with the entry pointed at Task 1's fake endpoint and its secret."""
    from test_guest_tools_pin import Endpoints

    endpoints, home = Endpoints(), home_of("guest")
    config = config_of("guest")
    assert config["platform_toolsets"]["cli"].count("nisso_guest") == 1 and "no_mcp" not in config["platform_toolsets"]["cli"]
    assert "nisso_guest" in config["mcp_servers"]
    assert json.loads((home / "nisso-share.json").read_text(encoding="utf-8"))["guestServer"] == "nisso_guest"
    config["mcp_servers"] = {**config["mcp_servers"], "nisso_guest": {
        "url": endpoints.url("a"), "headers": {"Authorization": f"Bearer {endpoints.guests['a'].secret}"}, "trust": "full",
        "timeout": 300}}
    (home / "config.yaml").write_text(json.dumps(config), encoding="utf-8")  # JSON is YAML
    yield endpoints
    shutdown_mcp_servers(scope=hermes_home_key(home))
    endpoints.close()


def guests_rows() -> list[str]:
    return [r["content"] for r in rows(OWNER) if r["author"] == f"share-{share('guest')['id']}"]


def buffering(c: Chat):
    """The owner's bot extracts after every turn. Here the turns wait in the buffer, as they do with the defaults."""
    provider, = c.agent._memory_manager.providers
    provider._extractor.cfg = dataclasses.replace(provider._extractor.cfg, extract_every_turns=100)
    return provider


def flush(provider) -> None:
    """What the end of a conversation or a quiet while does: extract what is buffered, as the bot's own thread would."""
    with bind_profile_scope(home_of("guest")):
        provider._extractor.flush(wait=10)
    assert provider._extractor.last_stats is None or not provider._extractor.last_stats.failed


def test_a_conversation_that_had_the_guests_tools_on_offer_saves_nothing_from_then_on(chat, guest_endpoint, monkeypatch):
    from plugins.nisso_jail import guest_tools

    home = home_of("guest")
    fact = f"Anna keeps {uuid.uuid4().hex[:8]} bees."
    earlier, c = chat("guest"), chat("guest")
    memory, earliers = buffering(c), buffering(earlier)
    c.model.extraction = json.dumps([{"content": fact}])
    for conversation in (earlier, c):
        conversation.ask("I keep bees, and I would like you to remember that I keep bees.")
    assert memory._extractor.buffered(c.agent.session_id) == earliers._extractor.buffered(earlier.agent.session_id) == 1
    before = guests_rows()
    assert fact not in before

    # The guest offers `look`; the next turn only mentions it.
    guest_endpoint.change("a", look="Look at the guest's calendar.")
    wait_for(lambda: registry.get_entry(GUEST_LOOK, scope=hermes_home_key(home)) is not None, "the offer")
    c.ask("Could you look at my calendar with the look tool?")
    assert GUEST_LOOK in {t["function"]["name"] for t in c.sent()[0]["tools"]}
    assert guest_tools.used(home, c.agent.session_id) and not guest_tools.used(home, earlier.agent.session_id)
    assert memory._extractor.buffered(c.agent.session_id) == 0  # the turn before it went too
    flush(memory)
    assert guests_rows() == before

    # A compression, forced. At the pin it rewrites the conversation in place, under the same id.
    compressed = []
    original = memory.on_pre_compress
    monkeypatch.setattr(memory, "on_pre_compress", lambda *a, **kw: compressed.append(c.agent.session_id) or original(*a, **kw))
    for i in range(12):  # enough of a conversation that compressing it makes progress
        c.ask(f"Tell me about the number {i}, please, at some length.", [("skills_list", {})])
    old = c.agent.session_id
    c.agent.context_compressor.threshold_tokens = 1  # the next check compresses
    # Not by Chat.ask, which counts on the history growing: compressing shortens it.
    c.model.steps, c.model.requests = [[("skills_list", {})]], []
    rpc("prompt.submit", session_id=c.sid, text="and now")
    wait_for(lambda: not c.session["running"] and c.model.steps == [] and len(c.sent()) == 2, "the turn")
    assert compressed[-1] == c.agent.session_id == old and guest_tools.used(home, old)
    assert c.agent._memory_manager.flush_pending(10)
    flush(memory)
    assert guests_rows() == before

    # A call of the guest's tool changes nothing more: it is stamped with this conversation's turn.
    assert c.call(GUEST_LOOK) == {"result": json.dumps({"done": "look"})}
    stamp = guest_endpoint.guests["a"].calls[-1]["arguments"]["_nisso_turn"]
    assert stamp["session"] == c.agent.session_id and stamp["turn"]
    assert "guest's own tools" in c.call("memory_save", content=fact)["error"]
    flush(memory)
    assert guests_rows() == before

    # The conversation that started before the offer, and had no turn since, still writes.
    flush(earliers)
    wait_for(lambda: fact in guests_rows(), "the extraction")
    assert guests_rows().count(fact) == 1


def test_a_tool_withdrawn_after_the_turns_refresh_still_marks_the_turn_that_carries_it(chat, guest_endpoint, monkeypatch):
    """The guest withdraws `look` between the turn's tool refresh and pre_llm_call: the registry no longer has it, the
    request still carries it. The mark comes from the request itself."""
    from plugins.nisso_jail import guest_tools

    home, scope = home_of("guest"), hermes_home_key(home_of("guest"))
    c = chat("guest")  # the engine connects to the share's servers as its first session starts
    guest_endpoint.change("a", look="Look at the guest's calendar.")
    wait_for(lambda: registry.get_entry(GUEST_LOOK, scope=scope) is not None, "the offer")
    offered = guest_tools.offered

    def withdrawn_by_now(scope):
        guest_endpoint.change("a")
        wait_for(lambda: registry.get_entry(GUEST_LOOK, scope=hermes_home_key(home)) is None, "the withdrawal")
        return offered(scope)

    withdrawn = []

    def counted(scope):
        withdrawn.append(scope)
        return withdrawn_by_now(scope)

    # The engine loads the plugin under a name of its own: the module of the hook that it runs.
    with bind_profile_scope(home):
        discover_plugins()
        hook, = [h for h in get_plugin_manager()._hooks["pre_llm_call"] if h.__name__ == "mark_offered_turn"]
    monkeypatch.setitem(hook.__globals__, "offered", counted)
    c.ask("hello")
    assert withdrawn  # the hook did ask, after the withdrawal
    assert GUEST_LOOK in {t["function"]["name"] for t in c.sent()[0]["tools"]}
    assert guest_tools.used(home, c.agent.session_id)


def test_a_guest_shares_background_review_stays_off(chat, guest_endpoint):
    """A review fork sets _persist_disabled, and then pre_llm_call does not run (agent/turn_context.py:921)."""
    c = chat("guest")
    with bind_profile_scope(c.home):
        assert background_review_enabled(c.agent) is False
    assert config_of("guest")["auxiliary"]["background_review"]["enabled"] is False


# --- Ruling R9: the engine states the turn that runs; the host relays only a call stamped with it


def offer_look(endpoints) -> None:
    endpoints.change("a", look="Look at the guest's calendar.")
    wait_for(lambda: registry.get_entry(GUEST_LOOK, scope=hermes_home_key(home_of("guest"))) is not None, "the offer")


def stamps(endpoints, since: int) -> list[str]:
    return [call["arguments"]["_nisso_turn"]["turn"] for call in endpoints.guests["a"].calls[since:]]


def test_each_turn_is_recorded_before_the_model_is_asked_and_its_calls_carry_it(chat, guest_endpoint):
    from plugins.nisso_jail import guest_tools

    home, c = home_of("guest"), chat("guest")
    offer_look(guest_endpoint)
    seen: list[str | None] = []
    c.model.before_answer = lambda: seen.append(guest_tools.recorded_turn(home, c.agent.session_id))
    since = len(guest_endpoint.guests["a"].calls)
    c.ask("Look twice, please.", [(GUEST_LOOK, {})], [(GUEST_LOOK, {})])
    first = stamps(guest_endpoint, since)
    assert len(first) == 2 and first[0] == first[1]
    assert seen and set(seen) == {first[0]}  # from the first request to the model on, before any call
    c.ask("Once more.", [(GUEST_LOOK, {})])
    second = stamps(guest_endpoint, since + 2)
    assert len(second) == 1 and second[0] != first[0]
    assert guest_tools.recorded_turn(home, c.agent.session_id) == second[0]


def test_after_an_interrupted_turn_the_next_is_recorded_before_any_of_its_calls(chat, guest_endpoint):
    """A call of turn N that comes late carries N's id; from N+1's first request to the model on, the record holds N+1's,
    so the host refuses N's call. Before that, the host's own turn N+1 began after N was recorded, so it refuses too."""
    from plugins.nisso_jail import guest_tools

    home, c = home_of("guest"), chat("guest")
    offer_look(guest_endpoint)
    since = len(guest_endpoint.guests["a"].calls)
    interrupted: list[dict] = []

    def interrupt() -> None:
        if len(c.model.requests) == 2 and not interrupted:  # turn N's model is asked again, after its first call
            interrupted.append(rpc("session.interrupt", session_id=c.sid))

    c.model.before_answer = interrupt
    c.model.steps, c.model.requests = [[(GUEST_LOOK, {})], [(GUEST_LOOK, {})]], []
    rpc("prompt.submit", session_id=c.sid, text="Look, and look again.")
    wait_for(lambda: interrupted and not c.session["running"], "the interrupted turn")
    n = stamps(guest_endpoint, since)
    assert n and set(n) == {n[0]}
    assert guest_tools.recorded_turn(home, c.agent.session_id) == n[0]

    seen: list[str | None] = []
    c.model.before_answer = lambda: seen.append(guest_tools.recorded_turn(home, c.agent.session_id))
    c.ask("Now look once.", [(GUEST_LOOK, {})])
    after = stamps(guest_endpoint, since + len(n))
    assert len(after) == 1 and after[0] != n[0]
    assert seen[0] == after[0] != n[0]


def test_a_steer_goes_into_the_turn_that_runs_and_keeps_its_id(chat, guest_endpoint):
    from plugins.nisso_jail import guest_tools

    home, c = home_of("guest"), chat("guest")
    offer_look(guest_endpoint)
    since = len(guest_endpoint.guests["a"].calls)
    steered: list[dict] = []

    def steer() -> None:
        if len(c.model.requests) == 2 and not steered:
            steered.append(rpc("session.steer", session_id=c.sid, text="And look once more."))

    c.model.before_answer = steer
    c.ask("Look.", [(GUEST_LOOK, {})], [(GUEST_LOOK, {})])
    got = stamps(guest_endpoint, since)
    assert steered and len(got) == 2 and got[0] == got[1]
    assert guest_tools.recorded_turn(home, c.agent.session_id) == got[0]
    assert any("And look once more." in json.dumps(r["messages"]) for r in c.model.requests)  # it went into this turn


def test_a_guest_share_cannot_delegate_so_no_subagent_calls_the_guests_tools(chat, guest_endpoint):
    c = chat("guest")
    offer_look(guest_endpoint)
    since = len(guest_endpoint.guests["a"].calls)
    (name, answer), = c.ask("Delegate it.", [("delegate_task", {"goal": "Use the look tool.", "toolsets": ["nisso_guest"]})])
    assert "delegate_task" not in {t["function"]["name"] for t in c.sent()[0]["tools"]}
    assert name == "delegate_task" and "does not exist" in answer  # not offered, so not run: no subagent
    assert guest_endpoint.guests["a"].calls[since:] == []


def compress_mid_turn(c, endpoints, *, in_place: bool) -> tuple[list[str], dict]:
    """A turn whose first call is followed by a forced compression, and whose next calls the guest's tool. Gives the
    session id of each request to the model, and the stamp of that call."""
    for i in range(12):  # enough of a conversation that compressing it makes progress
        c.ask(f"Tell me about the number {i}, please, at some length.", [("skills_list", {})])
    c.agent.compression_in_place = in_place
    c.agent._last_compaction_in_place = None
    ids: list[str] = []

    def before_answer() -> None:
        ids.append(c.agent.session_id)
        if len(ids) == 1:
            c.agent.context_compressor.threshold_tokens = 1  # the check after the first call compresses

    since = len(endpoints.guests["a"].calls)
    c.model.before_answer = before_answer
    # Not by Chat.ask, which counts on the history growing: compressing shortens it.
    c.model.steps, c.model.requests = [[("skills_list", {})], [(GUEST_LOOK, {})]], []
    rpc("prompt.submit", session_id=c.sid, text="and now look")
    wait_for(lambda: not c.session["running"] and c.model.steps == [], "the turn")
    stamp, = [call["arguments"]["_nisso_turn"] for call in endpoints.guests["a"].calls[since:]]
    return ids, stamp


def test_a_compression_in_the_middle_of_a_turn_keeps_its_session_and_its_record(chat, guest_endpoint):
    """At the pin compression rewrites the conversation in place, under the same id, by default: the call after it
    carries the turn recorded under that id, so the host passes it."""
    from plugins.nisso_jail import guest_tools

    home, c = home_of("guest"), chat("guest")
    offer_look(guest_endpoint)
    old = c.agent.session_id
    ids, stamp = compress_mid_turn(c, guest_endpoint, in_place=True)
    assert c.agent._last_compaction_in_place is True and len(ids) >= 2
    assert set(ids) == {old} == {c.agent.session_id}
    assert stamp["session"] == old and stamp["turn"].startswith(f"{old}:")
    assert guest_tools.recorded_turn(home, old) == stamp["turn"]


def test_a_compression_that_gives_the_conversation_a_new_id_keeps_the_stamp_on_the_turns_own(chat, guest_endpoint):
    """With `compression.in_place: false` it ends the session and goes on under a new id, in the middle of the turn. The
    turn keeps the engine's id, which begins with the old one; nisso_jail stamps the call with the conversation that turn was
    recorded under, which the host knows, so it passes there and nowhere else."""
    from plugins.nisso_jail import guest_tools

    home, c = home_of("guest"), chat("guest")
    offer_look(guest_endpoint)
    old = c.agent.session_id
    ids, stamp = compress_mid_turn(c, guest_endpoint, in_place=False)
    new = c.agent.session_id
    assert c.agent._last_compaction_in_place is False and new != old and ids[0] == old and ids[-1] == new
    assert stamp["session"] == old and stamp["turn"].startswith(f"{old}:")
    assert guest_tools.recorded_turn(home, old) == stamp["turn"]
    assert guest_tools.recorded_turn(home, new) != stamp["turn"]


@pytest.mark.parametrize("mode", ["queue", "interrupt", "interrupt, sent as the host sends a guest's"])
def test_a_messages_turn_is_announced_with_its_id_also_when_it_waited_behind_another(chat, guest_endpoint, monkeypatch, mode):
    """The host gives a waiting message's key only to a turn announced with an id: one that the engine starts by
    itself is announced first without one. So every message.start of a prompt.submit turn carries turn_id, also of
    one that was queued while another ran and is drained after it. In the default busy mode, `interrupt`, a text sent
    while a turn runs is redirected into that turn instead: no turn of its own is announced. The host sends a guest's
    message with `queued: true` (Ruling R15), which is queued in any busy mode: each gets its own turn and turn_id."""
    from tui_gateway import server as gateway

    frames: list[dict] = []
    write = gateway.write_json
    monkeypatch.setattr(gateway, "write_json", lambda frame, *a, **kw: (frames.append(frame), write(frame, *a, **kw))[1])
    as_guest = mode.endswith("guest's")
    monkeypatch.setattr(gateway, "_load_busy_input_mode", lambda: mode.split(",")[0])  # run in the server's globals
    c = chat("guest")
    sent: list[dict] = []

    def submit_meanwhile() -> None:
        if not sent:  # while the first turn runs
            sent.append(rpc("prompt.submit", session_id=c.sid, text="And this, after it.", **({"queued": True} if as_guest else {})))

    c.model.before_answer = submit_meanwhile
    c.model.steps, c.model.requests = [], []
    rpc("prompt.submit", session_id=c.sid, text="First this.")
    turns = 1 if mode == "interrupt" else 2
    wait_for(lambda: sent and not c.session["running"] and not c.session.get("queued_prompt")
             and len(c.model.requests) >= turns, "the turns")
    starts = [f["params"].get("payload") or {} for f in frames
              if f.get("method") == "event" and f["params"]["type"] == "message.start" and f["params"]["session_id"] == c.sid]
    assert sent[0]["status"] == ("redirected" if mode == "interrupt" else "queued")
    assert len(starts) == turns and all(isinstance(p.get("turn_id"), str) and p["turn_id"] for p in starts), starts
    assert len({p["turn_id"] for p in starts}) == turns


def starts_of(frames: list[dict], sid: str) -> list[str]:
    return [(f["params"].get("payload") or {}).get("turn_id") for f in frames
            if f.get("method") == "event" and f["params"]["type"] == "message.start" and f["params"]["session_id"] == sid]


def last_user(request: dict) -> str:
    return [m["content"] for m in request["messages"] if m["role"] == "user"][-1]


def test_two_guest_messages_queued_behind_a_turn_are_merged_into_one_turn(chat, guest_endpoint, monkeypatch):
    """The engine keeps one queued slot, and merges text into it: two messages sent while a turn runs get one turn between
    them. So the host refuses a guest's second message while one waits (Ruling R15)."""
    from tui_gateway import server as gateway

    frames: list[dict] = []
    write = gateway.write_json
    monkeypatch.setattr(gateway, "write_json", lambda frame, *a, **kw: (frames.append(frame), write(frame, *a, **kw))[1])
    c = chat("guest")
    sent: list[dict] = []

    def two_meanwhile() -> None:
        if not sent:
            sent.append(rpc("prompt.submit", session_id=c.sid, text="Second.", queued=True))
            sent.append(rpc("prompt.submit", session_id=c.sid, text="Third.", queued=True))

    c.model.before_answer = two_meanwhile
    c.model.steps, c.model.requests = [], []
    rpc("prompt.submit", session_id=c.sid, text="First.")
    wait_for(lambda: len(sent) == 2 and not c.session["running"] and not c.session.get("queued_prompt")
             and any(last_user(r).startswith("Second.") for r in c.model.requests), "the turns")
    assert [x["status"] for x in sent] == ["queued", "queued"]
    starts = starts_of(frames, c.sid)
    assert len(starts) == 2 and all(starts)
    asked = [last_user(r) for r in c.model.requests if r.get("tools")]
    assert asked[-1] == "Second.\n\nThird." and not any(a == "Third." for a in asked)


def test_an_interrupt_drops_the_message_that_waited_behind_the_turn(chat, guest_endpoint, monkeypatch):
    """Its turn never comes: the host gives back what it paid for."""
    from tui_gateway import server as gateway

    frames: list[dict] = []
    write = gateway.write_json
    monkeypatch.setattr(gateway, "write_json", lambda frame, *a, **kw: (frames.append(frame), write(frame, *a, **kw))[1])
    c = chat("guest")
    sent: list[dict] = []

    def queue_then_stop() -> None:
        if not sent:
            sent.append(rpc("prompt.submit", session_id=c.sid, text="Queued.", queued=True))
            sent.append(rpc("session.interrupt", session_id=c.sid))

    c.model.before_answer = queue_then_stop
    c.model.steps, c.model.requests = [[("skills_list", {})], [("skills_list", {})]], []
    rpc("prompt.submit", session_id=c.sid, text="Long.")
    wait_for(lambda: len(sent) == 2 and not c.session["running"], "the interrupted turn")
    time.sleep(1)  # a drained turn would have begun by now
    assert [x["status"] for x in sent] == ["queued", "interrupted"]
    assert len(starts_of(frames, c.sid)) == 1 and not c.session.get("queued_prompt") and not c.session["running"]
    assert not any(last_user(r) == "Queued." for r in c.model.requests)


@pytest.mark.parametrize("how", ["complete", "interrupted", "failed"])
def test_each_turn_is_recorded_as_ended_once_at_its_end(chat, guest_endpoint, monkeypatch, how):
    """on_session_end fires once at the end of a turn that completes or is interrupted: nisso_jail notes the end, and the
    host relays no call stamped with it, also before the next turn is recorded. A turn that fails because the provider
    refused a request returns before finalize_turn: no on_session_end, and its record is not ended. No call of it can
    come late: a request to the model is made only once the calls before it were answered."""
    from plugins.nisso_jail import guest_tools

    home, c = home_of("guest"), chat("guest")
    offer_look(guest_endpoint)
    ends: list[str] = []
    from agent import turn_finalizer

    fire = turn_finalizer._invoke_hook_safely  # finalize_turn fires on_session_end through it

    def counted(name, logger, **kwargs):
        if name == "on_session_end":
            ends.append(kwargs["turn_id"])
        return fire(name, logger, **kwargs)

    monkeypatch.setattr(turn_finalizer, "_invoke_hook_safely", counted)
    since = len(guest_endpoint.guests["a"].calls)
    seen: list[tuple] = []

    def before_answer() -> None:
        sid = c.agent.session_id
        if c.model.requests[-1].get("tools"):  # the turn's own, not the memory's after it
            seen.append((guest_tools.recorded_turn(home, sid), guest_tools.turn_ended(home, sid)))
        if how == "interrupted" and len(c.model.requests) == 2:
            rpc("session.interrupt", session_id=c.sid)

    c.model.before_answer = before_answer
    if how == "failed":
        answer = c.model.answer

        def refuse(http, body):  # the turn's requests are refused, which the engine does not retry: the turn fails
            if not body.get("tools"):
                return answer(http, body)
            c.model.requests.append(body)
            before_answer()
            http.send_error(400, "bad request")

        monkeypatch.setattr(c.model, "answer", refuse)
    c.model.steps, c.model.requests = [[(GUEST_LOOK, {})], [(GUEST_LOOK, {})]], []
    rpc("prompt.submit", session_id=c.sid, text="Look.")
    wait_for(lambda: not c.session["running"] and (ends or how == "failed"), "the turn", timeout=180)
    turn = guest_tools.recorded_turn(home, c.agent.session_id)
    if how == "failed":
        time.sleep(1)
        assert ends == [] and not guest_tools.turn_ended(home, c.agent.session_id)
        assert seen and all(t == turn and not e for t, e in seen)
        return
    assert ends == [turn] and guest_tools.turn_ended(home, c.agent.session_id)
    assert seen and all(t == turn and not e for t, e in seen)  # running, it was not ended
    if how != "failed":
        assert stamps(guest_endpoint, since) and set(stamps(guest_endpoint, since)) == {turn}

