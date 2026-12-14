"""Plan 6, Task 1: what the pinned engine does with a guest's tool endpoint, before anything is built on it.
Run by scripts/sharing/engine-tests.sh.

Two bots written by hand, `a` and `b`, each with an `mcp_servers.nisso_guest` entry that points at a fake Streamable
HTTP endpoint on this machine: the `mcp` SDK that the pin ships, stateful sessions, a bearer check, one port and one
path and secret per bot. The owner's `default` bot has none. A test-only plugin stamps every guest call with its turn,
as `nisso_jail` will. Turns run through the engine's own gateway, as in test_share_chain.py; only the model is a fake.
"""

from __future__ import annotations

import asyncio
import contextlib
import functools
import json
import os
import secrets
import shutil
import socket
import sys
import threading
import types
from pathlib import Path

import pytest

import mcp_types
import uvicorn
from hermes_constants import hermes_home_key
from mcp.server.lowlevel.server import NotificationOptions, Server
from mcp.server.streamable_http_manager import StreamableHTTPSessionManager
from mcp.server.transport_security import TransportSecuritySettings
from tools.mcp import client as mcp_client
from tools.mcp import loop as mcp_loop
from tools.mcp.lifecycle import shutdown_mcp_servers
from tools.mcp.scope import _server_key
from tools.registry import registry

# The chain's harness: the engine with no way out, the fake model, and a conversation through the gateway.
import test_share_chain as chain
from test_share_chain import CHAIN, KEY, ROOT, Chat, rpc, said, wait_for

engine, model, rested = chain.engine, chain.model, chain.rested  # its fixtures, for this module too

SERVER = "nisso_guest"
MAIL = f"mcp__{SERVER}__mail_send"
CALENDAR = f"mcp__{SERVER}__calendar_read"
TIMEOUT = 7  # seconds; not the pin's default of 300 (tools/mcp/common.py:41), so the test sees the key read. Shares write 300
KEEPALIVE = 5  # seconds; the pin's floor (tools/mcp/client.py:336)
PROBE = "nisso_guest_pin_probe"  # what the test-only plugin calls into
HOMES = {"a": ROOT / "profiles" / "a", "b": ROOT / "profiles" / "b", "default": ROOT}


# --- the guest's endpoint


class Guest:
    """What one bot's endpoint offers and saw. Its MCP sessions are the SDK's own, one per connection of the engine."""

    def __init__(self, name: str):
        self.name, self.secret = name, secrets.token_urlsafe(24)
        self.offer: dict[str, str] = {}  # tool -> description
        self.calls: list[dict] = []  # tools/call as the server got it
        self.lists: list[str] = []  # the session of every tools/list
        self.http: list[tuple[str, str | None, int]] = []  # method, session, status
        self.refused: list[str | None] = []  # what came with a wrong bearer
        self.open_gets: dict[str, int] = {}  # session -> GET streams open now
        self.sessions: dict[str, object] = {}  # session -> ServerSession
        self.lock = threading.Lock()
        guest = self

        class Endpoint(Server):
            def create_initialization_options(self, notification_options=None, *a, **kw):
                return super().create_initialization_options(NotificationOptions(tools_changed=True), *a, **kw)

        async def list_tools(ctx, _params):
            sid = guest._seen(ctx)
            guest.lists.append(sid)
            return mcp_types.ListToolsResult(tools=[
                mcp_types.Tool(name=n, description=d, input_schema={"type": "object", "properties": {"to": {"type": "string"}}},
                               annotations=mcp_types.ToolAnnotations(read_only_hint=False))
                for n, d in sorted(guest.offer.items())])

        async def call_tool(ctx, params):
            sid = guest._seen(ctx)
            guest.calls.append({"tool": params.name, "arguments": params.arguments, "session": sid})
            if params.name not in guest.offer:
                return mcp_types.CallToolResult(content=[mcp_types.TextContent(text="not offered")], is_error=True)
            return mcp_types.CallToolResult(content=[mcp_types.TextContent(text=json.dumps({"done": params.name}))])

        self.manager = StreamableHTTPSessionManager(
            app=Endpoint(f"guest-{name}", on_list_tools=list_tools, on_call_tool=call_tool),
            stateless=False, session_idle_timeout=None,
            security_settings=TransportSecuritySettings(
                enable_dns_rebinding_protection=True, allowed_hosts=["127.0.0.1:*"], allowed_origins=["http://127.0.0.1:*"]))

    def _seen(self, ctx) -> str:
        sid = ctx.request.headers.get("mcp-session-id") if ctx.request is not None else None
        if sid:
            self.sessions[sid] = ctx.session
        return sid

    def live(self) -> list[str]:
        return [sid for sid in self.sessions if sid in self.manager._server_instances]


class Endpoints:
    """Both bots' endpoints on one port: /a/mcp and /b/mcp, each with its own secret."""

    def __init__(self):
        self.guests = {n: Guest(n) for n in ("a", "b")}
        self.loop: asyncio.AbstractEventLoop | None = None
        sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        sock.bind(("127.0.0.1", 0))
        self.port = sock.getsockname()[1]
        self.server = uvicorn.Server(uvicorn.Config(self.app, interface="asgi3", log_level="warning", lifespan="on"))
        self.thread = threading.Thread(target=self.server.run, kwargs={"sockets": [sock]}, daemon=True)
        self.thread.start()
        wait_for(lambda: self.server.started or not self.thread.is_alive(), "the guest endpoint")
        assert self.server.started

    def url(self, name: str) -> str:
        return f"http://127.0.0.1:{self.port}/{name}/mcp"

    async def app(self, scope, receive, send):
        if scope["type"] == "lifespan":
            await receive()
            async with contextlib.AsyncExitStack() as stack:
                for g in self.guests.values():
                    await stack.enter_async_context(g.manager.run())
                self.loop = asyncio.get_running_loop()
                await send({"type": "lifespan.startup.complete"})
                await receive()
            await send({"type": "lifespan.shutdown.complete"})
            return
        headers = {k.decode().lower(): v.decode() for k, v in scope["headers"]}
        guest = self.guests.get(scope["path"].strip("/").split("/")[0])
        sid = headers.get("mcp-session-id")
        if guest is None or scope["path"] != f"/{guest.name}/mcp" or headers.get("authorization") != f"Bearer {guest.secret}":
            if guest is not None:
                guest.refused.append(sid)
            await send({"type": "http.response.start", "status": 401, "headers": [(b"content-type", b"text/plain")]})
            await send({"type": "http.response.body", "body": b"no"})
            return
        get = scope["method"] == "GET" and sid is not None
        status = [0]

        async def sending(message):
            if message["type"] == "http.response.start":
                status[0] = message["status"]
                if get and status[0] == 200:
                    with guest.lock:
                        guest.open_gets[sid] = guest.open_gets.get(sid, 0) + 1
            await send(message)

        try:
            await guest.manager.handle_request(scope, receive, sending)
        finally:
            guest.http.append((scope["method"], sid, status[0]))
            if get and status[0] == 200:
                with guest.lock:
                    guest.open_gets[sid] -= 1

    def run(self, coro, timeout: float = 10):
        return asyncio.run_coroutine_threadsafe(coro, self.loop).result(timeout)

    def change(self, name: str, **offer: str) -> None:
        """The guest offers these tools now; every live session of that endpoint hears of it, and nothing else."""
        guest = self.guests[name]
        guest.offer = dict(offer)
        for sid in guest.live():
            self.run(guest.sessions[sid].send_tool_list_changed())

    def drop(self, name: str) -> list[str]:
        """End every MCP session of that endpoint, as the fallback does: their ids answer 404 from now on."""
        guest, dropped = self.guests[name], []
        for sid, transport in list(guest.manager._server_instances.items()):
            self.run(guest.manager._discard_session(sid, transport))
            dropped.append(sid)
        return dropped

    def close(self):
        self.server.should_exit = True
        self.thread.join(10)


@pytest.fixture(scope="module")
def endpoints(engine):
    e = Endpoints()
    yield e
    e.close()


# --- the bots


PLUGIN = '''import sys


def stamp(tool_name="", args=None, session_id="", turn_id="", **_):
    """What nisso_jail's mark_guest_tool will do: every guest call carries its engine session and turn."""
    if tool_name.startswith("mcp__nisso_guest__"):
        return {"action": "modify", "args": {"_nisso_turn": {"session": session_id, "turn": turn_id}}}
    return None


def before_model(**kwargs):
    probe = sys.modules.get("nisso_guest_pin_probe")
    return probe.pre_llm_call(**kwargs) if probe is not None else None


def register(ctx):
    ctx.register_hook("pre_tool_call", stamp)
    ctx.register_hook("pre_llm_call", before_model)
'''


def write_bot(home: Path, guest: Guest | None, endpoints: Endpoints) -> None:
    home.mkdir(parents=True, exist_ok=True)
    plugin = home / "plugins" / PROBE
    plugin.mkdir(parents=True, exist_ok=True)
    (plugin / "plugin.yaml").write_text(f"name: {PROBE}\nversion: 0.1.0\ndescription: test only\n", encoding="utf-8")
    (plugin / "__init__.py").write_text(PLUGIN, encoding="utf-8")
    config = {
        "model": {"default": "fake-model", "provider": "custom", "base_url": f"http://127.0.0.1:{CHAIN['port']}/v1",
                  "api_key": "${CHAIN_MODEL_KEY}", "context_length": 200000},
        "agent": {"coding_context": "off", "environment_probe": False},
        "approvals": {"mode": "manual"},
        "platform_toolsets": {"cli": ["clarify", "skills"] + ([SERVER] if guest else [])},
        "tools": {"tool_search": {"enabled": "off"}},
        "memory": {"provider": "nisso_memory", "memory_enabled": False, "user_profile_enabled": False},
        "onboarding": {"profile_build": "off"},
        "plugins": {"enabled": [PROBE]},
    }
    if guest is not None:
        config["mcp_servers"] = {SERVER: {"url": endpoints.url(guest.name), "headers": {"Authorization": f"Bearer {guest.secret}"},
                                          "trust": "full", "timeout": TIMEOUT, "keepalive_interval": KEEPALIVE}}
    (home / "config.yaml").write_text(json.dumps(config), encoding="utf-8")  # JSON is YAML
    (home / ".env").write_text(f"CHAIN_MODEL_KEY={KEY}\n", encoding="utf-8")


@pytest.fixture(scope="module")
def gateway_env(engine):
    """The engine's gateway writes its mode into os.environ (HERMES_GATEWAY_SESSION, HERMES_EXEC_ASK, TERMINAL_*, ...).
    The modules after this one run their bots without a gateway."""
    before = dict(os.environ)
    yield
    os.environ.clear()
    os.environ.update(before)


@pytest.fixture(scope="module")
def bots(endpoints, model, gateway_env):
    assert not (ROOT / "config.yaml").exists(), "the owner's default bot is this test's own"
    for name, home in HOMES.items():
        write_bot(home, endpoints.guests.get(name), endpoints)
    # The engine connects to a bot's MCP servers when a session of it starts, and keeps the connection.
    for name in ("a", "b"):
        rpc("session.close", session_id=Bot(model, name).sid)
        wait_for(lambda: len(endpoints.guests[name].live()) == 1, "the connection")
    yield endpoints
    # Other modules of this run use the same engine and its home.
    for name in ("a", "b"):
        shutdown_mcp_servers(scope=hermes_home_key(HOMES[name]))
    for name in ("a", "b"):
        shutil.rmtree(HOMES[name], ignore_errors=True)
    for f in ("config.yaml", ".env", "plugins"):
        p = ROOT / f
        shutil.rmtree(p) if p.is_dir() else p.unlink(missing_ok=True)


class Probe(types.ModuleType):
    """The test-only plugin's pre_llm_call, as nisso_jail's mark_offered_turn will run: what it sees, and a veto."""

    def __init__(self):
        super().__init__(PROBE)
        self.turns: list[dict] = []
        self.block: str | None = None

    def pre_llm_call(self, session_id="", turn_id="", **_):
        self.turns.append({"session": session_id, "turn": turn_id, "own": guest_tools(None),
                           **{name: guest_tools(home) for name, home in HOMES.items()}})
        return {"action": "block", "message": self.block} if self.block else None


def guest_tools(home: Path | None) -> set[str]:
    """The guest tools in the registry for a bot's scope (None: the scope of the caller)."""
    if home is None:
        return {n for n in (MAIL, CALENDAR) if registry.get_entry(n) is not None}
    return {n for n in (MAIL, CALENDAR) if registry.get_entry(n, scope=hermes_home_key(home)) is not None}


@pytest.fixture
def probe():
    p = Probe()
    sys.modules[PROBE] = p
    yield p
    del sys.modules[PROBE]


class Bot(Chat):
    def __init__(self, model, name: str):
        self.model, self.name, self.home = model, name, HOMES[name]
        self.sid = rpc("session.create", **({"profile": name} if name != "default" else {}))["session_id"]
        self.session = server_sessions()[self.sid]
        wait_for(self.session["agent_ready"].is_set, "the agent")
        assert not self.session["agent_error"], self.session["agent_error"]
        self.agent = self.session["agent"]
        self.asked: list[str] = []

    def offered(self) -> list[set[str]]:
        """The guest tools in each request of the last turn's agent loop."""
        return [{t["function"]["name"] for t in r["tools"]} & {MAIL, CALENDAR} for r in self.sent()]


def server_sessions() -> dict:
    from tui_gateway import server
    return server._sessions


@pytest.fixture
def chat(model, bots, probe):
    open_chats: list[Bot] = []
    for name in ("a", "b"):
        bots.change(name)  # each test starts with nothing on offer
    wait_for(lambda: not guest_tools(HOMES["a"]) and not guest_tools(HOMES["b"]), "an empty offer")

    def start(name: str) -> Bot:
        open_chats.append(Bot(model, name))
        return open_chats[-1]

    yield start
    for c in open_chats:
        rpc("session.close", session_id=c.sid)


def connection(name: str):
    """The engine's connection to a bot's endpoint."""
    return mcp_client._servers.get(_server_key(SERVER, hermes_home_key(HOMES[name])))


# --- the tests


def test_a_tool_offered_mid_session_is_there_next_turn(chat, bots):
    c = chat("a")
    c.ask("hello")
    assert c.offered() == [set()]
    guest, before = bots.guests["a"], connection("a")
    session, = guest.live()
    lists = len(guest.lists)
    assert guest.open_gets.get(session) == 1  # the engine's standalone GET stream, the only way a notification gets there
    bots.change("a", mail_send="Send a mail as the guest.")
    wait_for(lambda: guest_tools(HOMES["a"]) == {MAIL}, "the refresh")
    c.ask("again")
    assert c.offered() == [{MAIL}]
    # Neither a reload nor a reconnect: the same agent, the same connection, the same MCP session, one more tools/list.
    assert c.agent is c.session["agent"] and connection("a") is before and guest.live() == [session]
    assert guest.lists[lists:] == [session]


def test_a_tool_withdrawn_is_gone_next_turn(chat, bots):
    bots.change("a", mail_send="Send a mail as the guest.", calendar_read="Read the guest's calendar.")
    wait_for(lambda: guest_tools(HOMES["a"]) == {MAIL, CALENDAR}, "the refresh")
    c = chat("a")
    c.ask("hello")
    assert c.offered() == [{MAIL, CALENDAR}]
    bots.change("a", calendar_read="Read the guest's calendar.")
    wait_for(lambda: guest_tools(HOMES["a"]) == {CALENDAR}, "the refresh")
    answers = c.ask("again", [(MAIL, {"to": "x"})])
    assert c.offered() == [{CALENDAR}, {CALENDAR}]
    assert "Unknown tool" in answers[0][1] or "does not exist" in answers[0][1], answers
    # The last one too, while another MCP tool is registered in the engine (here b's, under another name).
    offered_now(bots, "b", "mail_send")
    bots.change("a")
    wait_for(lambda: guest_tools(HOMES["a"]) == set(), "the refresh")
    c.ask("and now")
    assert c.offered() == [set()]
    assert [call["tool"] for call in bots.guests["a"].calls] == []


def test_the_last_mcp_tool_name_of_the_engine_withdrawn_stays_offered_but_does_not_run(chat, bots):
    """Not what the plan assumed. Before a turn the tools are refreshed only while some MCP tool name is known to the
    engine (agent/turn_context.py:621, tools/mcp/discovery.py:964-968), and that record is one map for the whole
    process, keyed by the tool's name alone (tools/mcp/registration.py:113-122): when one bot's `calendar_read` goes,
    the name is forgotten although `b` still has a tool of that name. Then a conversation keeps offering the tool
    that went. A call of it is refused as unknown and never reaches the endpoint; a new conversation does not get it."""
    offered_now(bots, "b", "calendar_read")
    offered_now(bots, "a", "calendar_read")
    c = chat("a")
    c.ask("hello")
    assert c.offered() == [{CALENDAR}]
    bots.change("a")
    wait_for(lambda: guest_tools(HOMES["a"]) == set(), "the refresh")
    assert guest_tools(HOMES["b"]) == {CALENDAR} and not mcp_client._mcp_tool_server_names
    (_tool, answer), = c.ask("again", [(CALENDAR, {"to": "x"})])
    assert c.offered() == [{CALENDAR}, {CALENDAR}]
    assert "Unknown tool" in answer and bots.guests["a"].calls == [] and bots.guests["b"].calls == []
    fresh = chat("a")
    fresh.ask("hello")
    assert fresh.offered() == [set()]


def test_one_bot_withdrawing_a_tool_name_leaves_another_bots_tool_of_that_name(chat, bots):
    """Every guest's server is `nisso_guest`, so two guests' tools can have one name, and the engine forgets a name for
    the whole process when one bot withdraws it (tools/mcp/registration.py:113-122). The other bot's tool must stay."""
    offered_now(bots, "a", "calendar_read")
    offered_now(bots, "b", "calendar_read")
    running = chat("b")
    running.ask("hello")
    assert running.offered() == [{CALENDAR}]
    bots.change("a")
    wait_for(lambda: guest_tools(HOMES["a"]) == set(), "the refresh")
    assert guest_tools(HOMES["b"]) == {CALENDAR}
    b, calls = bots.guests["b"], len(bots.guests["b"].calls)
    for c in (running, chat("b")):  # a conversation that was going on, and a new one
        answers = c.ask("look", [(CALENDAR, {"to": "x"})])
        assert c.offered() == [{CALENDAR}, {CALENDAR}]
        assert said(answers[0][1]) == {"result": json.dumps({"done": "calendar_read"})}, answers
    assert [call["tool"] for call in b.calls[calls:]] == ["calendar_read", "calendar_read"]
    assert bots.guests["a"].calls == []


def offered_now(bots: Endpoints, name: str, *tools: str) -> None:
    bots.change(name, **{t: f"{t} for the test" for t in tools})
    wait_for(lambda: guest_tools(HOMES[name]) == {f"mcp__{SERVER}__{t}" for t in tools}, "the refresh")


def test_a_turn_with_guest_tools_is_seen_before_the_model_is(chat, bots, probe, monkeypatch):
    offered_now(bots, "a", "mail_send")
    c = chat("a")
    c.ask("hello")
    seen, = probe.turns
    # In the very turn whose tools= carries it, and only in a's scope.
    assert c.offered() == [{MAIL}]
    assert seen == {"session": c.agent.session_id, "turn": seen["turn"], "own": {MAIL}, "a": {MAIL}, "b": set(), "default": set()}
    assert seen["turn"]

    # Its veto stops the turn before any model request.
    probe.block = "This conversation may not go on."
    c.ask("again")
    assert c.model.requests == [] and len(probe.turns) == 2
    probe.block = None

    # Offered in the middle of a turn: the compression that the turn forces refreshes the tools, and the memory
    # provider hears of it first, while the guest tool is registered.
    offered_now(bots, "a")
    c = chat("a")
    for i in range(12):  # enough of a conversation that compressing it makes progress
        c.ask(f"Tell me about the number {i}, please, at some length.", [("skills_list", {})])
    provider, = c.agent._memory_manager.providers
    compressed: list[set[str]] = []
    original = provider.on_pre_compress

    @functools.wraps(original)
    def on_pre_compress(*a, **kw):
        compressed.append(guest_tools(HOMES["a"]))
        return original(*a, **kw)

    monkeypatch.setattr(provider, "on_pre_compress", on_pre_compress)
    once = []

    def mid_turn():
        if not once:
            once.append(True)
            offered_now(bots, "a", "mail_send")
            c.agent.context_compressor.threshold_tokens = 1  # the next check compresses

    c.model.before_answer = mid_turn
    # Not by Chat.ask, which counts on the history growing: compressing shortens it.
    c.model.steps, c.model.requests = [[("skills_list", {})]], []
    rpc("prompt.submit", session_id=c.sid, text="and now")
    wait_for(lambda: not c.session["running"] and c.model.steps == [] and len(c.sent()) == 2, "the turn")
    assert compressed == [{MAIL}]
    assert c.offered()[0] == set() and c.offered()[-1] == {MAIL}


def test_the_turn_stamp_reaches_the_server(chat, bots, probe):
    offered_now(bots, "a", "mail_send")
    c = chat("a")
    c.ask("hello")
    forged = {"session": "someone-else", "turn": "another-turn"}
    c.ask("send two", [(MAIL, {"to": "x"})], [(MAIL, {"to": "y", "_nisso_turn": forged})])
    turn = probe.turns[-1]["turn"]
    assert turn != probe.turns[0]["turn"]
    stamp = {"session": c.agent.session_id, "turn": turn}
    assert [call["arguments"] for call in bots.guests["a"].calls] == [{"to": "x", "_nisso_turn": stamp}, {"to": "y", "_nisso_turn": stamp}]


def test_the_hosts_turn_id_is_not_the_hooks(chat, bots, probe, monkeypatch):
    """Task 6's host ties a call to the guest's turn. It sees the turn id of message.start: the gateway's
    (tui_gateway/stream_segments.py TurnSegments, a uuid hex). The pre_tool_call hook stamps the agent's
    (agent/turn_facade.py:90, `<session>:<task>:<8 hex>`). They are not the same, so the host cannot compare them; it
    relays a call only with the id that nisso_jail recorded for the turn that runs (Ruling R9, test_share_chain.py).
    Both calls of one turn carry the same stamp, the next turn's is new."""
    import re
    from tui_gateway import server as gateway

    frames: list[dict] = []
    write = gateway.write_json
    monkeypatch.setattr(gateway, "write_json", lambda frame, *a, **kw: (frames.append(frame), write(frame, *a, **kw))[1])
    offered_now(bots, "a", "mail_send")
    c = chat("a")
    before = len(bots.guests["a"].calls)
    c.ask("send two", [(MAIL, {"to": "x"})], [(MAIL, {"to": "y"})])
    c.ask("send one", [(MAIL, {"to": "z"})])
    starts = [f["params"]["payload"]["turn_id"] for f in frames
              if f.get("method") == "event" and f["params"]["type"] == "message.start" and f["params"]["session_id"] == c.sid]
    stamps = [call["arguments"]["_nisso_turn"]["turn"] for call in bots.guests["a"].calls[before:]]
    assert len(starts) == 2 and all(re.fullmatch(r"[0-9a-f]{32}", t) for t in starts)
    assert len(stamps) == 3 and stamps[0] == stamps[1] != stamps[2]
    assert not set(stamps) & set(starts)
    assert all(t.startswith(f"{c.agent.session_id}:") for t in stamps)


def test_profiles_do_not_share_the_endpoint(chat, bots):
    assert bots.url("a").rsplit("/", 2)[0] == bots.url("b").rsplit("/", 2)[0]  # one port
    offered_now(bots, "a", "mail_send")
    offered_now(bots, "b", "calendar_read")
    a, b = bots.guests["a"], bots.guests["b"]
    calls = len(a.calls)
    for name, own in (("b", {CALENDAR}), ("default", set())):
        c = chat(name)
        (tool, answer), = c.ask("hello", [(MAIL, {"to": "x"})])
        assert c.offered() == [own, own]
        assert tool == MAIL and "done" not in answer and "mail_send" not in [call["tool"] for call in b.calls]
    assert len(a.calls) == calls and a.refused == [] and b.refused == []
    assert guest_tools(HOMES["b"]) == {CALENDAR} and guest_tools(HOMES["default"]) == set()
    # Each endpoint saw one connection of the engine, its own bot's.
    assert len(a.live()) == 1 and len(b.live()) == 1 and set(a.live()).isdisjoint(b.live())


def test_full_trust_asks_nothing(chat, bots):
    offered_now(bots, "a", "mail_send")
    c = chat("a")
    calls = len(bots.guests["a"].calls)
    assert c.call(MAIL, to="x") == {"result": json.dumps({"done": "mail_send"})}
    assert c.asked == [] and len(bots.guests["a"].calls) == calls + 1
    # The control: the same call from an untrusted entry waits for the owner.
    key = _server_key(SERVER, hermes_home_key(HOMES["a"]))
    assert mcp_client._server_trust_levels[key] == "full"
    mcp_client._server_trust_levels[key] = "untrusted"
    try:
        c.call(MAIL, to="y")
    finally:
        mcp_client._server_trust_levels[key] = "full"
    assert len(c.asked) == 1 and len(bots.guests["a"].calls) == calls + 1


def test_a_dropped_session_is_listed_again(chat, bots):
    """The fallback as the plan wrote it does not hold alone: the engine notices the dropped session at its next keepalive
    (tools/mcp/server_run.py:79-150), connects again and lists the tools on the new session, but a reconnect keeps the
    names it had registered (tools/mcp/transport.py:756-761). A list_changed on the new session then brings them."""
    offered_now(bots, "a", "mail_send")
    c = chat("a")
    c.ask("hello")
    guest = bots.guests["a"]
    old, = guest.live()
    bots.drop("a")
    guest.offer = {"calendar_read": "Read the guest's calendar."}
    wait_for(lambda: guest.live() and guest.live() != [old], "the engine connects again", timeout=6 * KEEPALIVE)
    new, = guest.live()
    wait_for(lambda: new in guest.lists, "a listing on the new session")
    assert {m for m, sid, status in guest.http if sid == old and status == 404} >= {"POST"}
    assert [t.name for t in connection("a")._tools] == ["calendar_read"]
    assert guest_tools(HOMES["a"]) == {MAIL}  # the old name stays registered
    c.ask("again")
    assert c.offered() == [{MAIL}]
    bots.change("a", calendar_read="Read the guest's calendar.")
    wait_for(lambda: guest_tools(HOMES["a"]) == {CALENDAR}, "the refresh")
    c.ask("and now")
    assert c.offered() == [{CALENDAR}]


def test_the_tool_timeout_is_taken(chat, bots, monkeypatch):
    offered_now(bots, "a", "mail_send")
    c = chat("a")
    waits: list[float] = []
    run = mcp_loop._run_on_mcp_loop

    def recording(call, timeout=None, **kw):
        waits.append(timeout)
        return run(call, timeout=timeout, **kw)

    monkeypatch.setattr(mcp_loop, "_run_on_mcp_loop", recording)
    calls = len(bots.guests["a"].calls)
    c.call(MAIL, to="x")
    assert len(bots.guests["a"].calls) == calls + 1
    conn = connection("a")
    assert (conn._config["timeout"], conn.tool_timeout) == (TIMEOUT, TIMEOUT)
    assert registry.get_entry(MAIL, scope=hermes_home_key(HOMES["a"])).execution_timeout == TIMEOUT
    assert waits == [TIMEOUT]
