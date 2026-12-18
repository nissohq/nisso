"""The cards of a conversation's work, with the real engine: its hooks, its boards, and a whole turn of a bot against a model
that is played here. Run by scripts/sharing/engine-tests.sh."""

from __future__ import annotations

import json
import os
import sqlite3
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest

if os.environ.get("NISSO_ENGINE_TESTS") != "1":
    pytest.exit("run these with scripts/sharing/engine-tests.sh: they must not see the real ~/.hermes", 2)

from agent.runtime_scope import bind_profile_scope
from hermes_cli import kanban_db as kb
from hermes_cli import kanban_db_connect as kbc
from hermes_cli import nisso_board as nb
from plugins.nisso_projects import cards, context

KEY = "20261217_100000_abcdef"


@pytest.fixture
def home(tmp_path, monkeypatch):
    for name in [n for n in os.environ if n.startswith(("HERMES_KANBAN", "HERMES_SESSION", "HERMES_CRON"))]:
        monkeypatch.delenv(name)
    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    monkeypatch.setenv("HERMES_KANBAN_HOME", str(tmp_path))
    for bot in ("neo-nisso", "bard-nisso", "share-0123456789abcdef"):
        (tmp_path / "profiles" / bot).mkdir(parents=True)
        (tmp_path / "profiles" / bot / "config.yaml").write_text("{}\n")
    (tmp_path / nb.KANBAN_FILE).write_text('{"v": 1, "enabled": true}')
    cards._last.clear()
    context.forget()
    yield tmp_path
    cards.forget()


@pytest.fixture
def says(monkeypatch):
    """What the small model answers, one for each turn; an exception or nothing left is a failed call."""
    replies: list = []

    def ask(_messages):
        r = replies.pop(0)
        if isinstance(r, Exception):
            raise r
        return json.dumps(r)
    monkeypatch.setattr(cards, "_ask", ask)
    return replies


def turn(home, message, *, work=("terminal",), n=[0], session=KEY, end=True, ends_as=None, bot="neo-nisso", **how):
    n[0] += 1
    tid = f"turn-{n[0]}"
    with bind_profile_scope(home / "profiles" / bot):
        cards.turn_started(session_id=session, turn_id=tid, user_message=message, conversation_history=[], platform="desktop")
        for tool in work:
            assert cards.tool_used(tool_name=tool, args={}, session_id=session, turn_id=tid) is None
        if end:
            cards.turn_answered(session_id=session, turn_id=tid, assistant_response="It is ready.")
            cards.turn_ended(session_id=ends_as or session, turn_id=tid, completed=True, **how)
    cards.settle()


def board(slug="default") -> list[tuple]:
    with kbc.connect_closing(board=slug) as c:
        return [(r["title"], r["status"]) for r in c.execute("SELECT title, status FROM tasks ORDER BY created_at, rowid")]


def test_a_card_for_each_task_and_none_for_talk(home, says):
    says += [{"new": ["Fix the login", "Write the letter"]}, {"continue": [2]}, {"new": ["Book the flight"]}]
    turn(home, "How are you?", work=())
    turn(home, "What did I say yesterday?", work=("session_search", "hindsight_recall"))
    assert board() == []
    turn(home, "Fix the login and write the letter", work=("terminal", "write_file", "terminal"))
    assert board() == [("Fix the login", "done"), ("Write the letter", "done")]
    turn(home, "The letter should be shorter", end=False)
    assert board() == [("Fix the login", "done"), ("Write the letter", "running")]
    turn(home, "Book the flight")
    # The turn before never ended; the next one ended it.
    assert board() == [("Fix the login", "done"), ("Write the letter", "done"), ("Book the flight", "done")]


def test_without_a_model_the_work_still_has_its_card(home, says):
    turn(home, "Please write a new page for the bakery, with photos")
    turn(home, "all right")
    assert board() == [("Please write a new page for the bakery, with photos", "done")]
    with kbc.connect_closing() as c:
        [t] = kb.list_tasks(c)
        assert len(kb.list_runs(c, t.id)) == 2 and t.assignee == "neo-nisso" and t.session_id == KEY


@pytest.mark.parametrize("how, outcome", [({"interrupted": True}, "stopped"), ({"failed": True}, "failed"), ({}, "completed")])
def test_how_the_turn_ended(home, says, how, outcome):
    says += [{"new": ["Fix the login"]}]
    turn(home, "Fix the login", **how)
    with kbc.connect_closing() as c:
        [t] = kb.list_tasks(c)
        run = kb.list_runs(c, t.id)[-1]
        assert (t.status, run.outcome, run.summary) == ("done", outcome, "It is ready." if outcome == "completed" else None)


def test_a_compression_in_the_middle_of_the_turn(home, says):
    says += [{"new": ["Fix the login"]}, {"continue": [1]}]
    with sqlite3.connect(home / "profiles" / "neo-nisso" / "state.db") as c:
        c.execute("CREATE TABLE sessions (id TEXT, parent_session_id TEXT, source TEXT, end_reason TEXT)")
        c.executemany("INSERT INTO sessions VALUES (?, ?, 'desktop', ?)", [(KEY, None, "compression"), ("after", KEY, None)])
    c.close()
    turn(home, "Fix the login", ends_as="after")
    turn(home, "go on", session="after")
    assert board() == [("Fix the login", "done")]


def test_the_project_s_board(home, says):
    says += [{"new": ["Fix the login"]}]
    kb.create_board("webshop", name="Webshop")
    (home / context.INDEX_FILE).write_text(json.dumps({
        "v": 1, "enabled": True, "projects": {"p_1": {"name": "Webshop", "board": "webshop", "rev": "r"}},
        "sessions": {f"neo-nisso/{KEY}": "p_1"}, "jobs": {}, "tasks": {}, "boards": {}}))
    turn(home, "Fix the login")
    assert (board("webshop"), board()) == ([("Fix the login", "done")], [])


@pytest.mark.parametrize("what", ["off", "no file", "guest", "worker", "cron"])
def test_no_card(home, says, monkeypatch, what):
    bot = "neo-nisso"
    if what == "off":
        (home / nb.KANBAN_FILE).write_text('{"v": 1, "enabled": false}')
    if what == "no file":
        (home / nb.KANBAN_FILE).unlink()
    if what == "guest":
        bot = "share-0123456789abcdef"
    if what == "worker":
        monkeypatch.setenv("HERMES_KANBAN_TASK", "t_1")
    if what == "cron":
        with sqlite3.connect(home / "profiles" / bot / "state.db") as c:
            c.execute("CREATE TABLE sessions (id TEXT, parent_session_id TEXT, source TEXT, end_reason TEXT)")
            c.execute("INSERT INTO sessions VALUES (?, NULL, 'cron', NULL)", (KEY,))
        c.close()
    turn(home, "Fix the login", bot=bot)
    assert board() == []


def test_off_refuses_the_tool(home):
    assert cards.tool_used(tool_name="kanban_create", args={"title": "x"}) is None
    (home / nb.KANBAN_FILE).write_text('{"v": 1, "enabled": false}')
    assert cards.tool_used(tool_name="kanban_create", args={"title": "x"})["action"] == "block"


def test_a_board_that_is_locked_holds_up_no_turn(home, says):
    says += [{"new": ["Fix the login"]}]
    with kbc.connect_closing() as c:
        c.execute("BEGIN IMMEDIATE")
        started = time.monotonic()
        with bind_profile_scope(home / "profiles" / "neo-nisso"):
            cards.turn_started(session_id=KEY, turn_id="t", user_message="x", platform="desktop")
            cards.tool_used(tool_name="terminal", args={}, session_id=KEY, turn_id="t")
            cards.turn_ended(session_id=KEY, turn_id="t")
        assert time.monotonic() - started < 1
        c.rollback()
    cards.settle()
    assert board() == [("Fix the login", "done")]


# ---------- a whole turn ----------

class Model(BaseHTTPRequestHandler):
    """The bot's model, and the small one: the first asks for one command and then answers."""
    seen: list[str] = []

    def log_message(self, *_):
        pass

    def do_GET(self):
        self.reply({"object": "list", "data": [{"id": "fake-model", "context_length": 200000}]})

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        messages = body.get("messages") or []
        small = "task board of a person" in json.dumps(messages[:1])
        Model.seen.append("small" if small else "bot")
        if small:
            message = {"role": "assistant", "content": '{"continue": [], "new": ["List the folder"]}'}
        elif any(m.get("role") == "tool" for m in messages):
            message = {"role": "assistant", "content": "The folder is empty."}
        else:
            message = {"role": "assistant", "content": None, "tool_calls": [{
                "index": 0, "id": "call_1", "type": "function", "function": {"name": "terminal", "arguments": '{"command": "ls"}'}}]}
        finish = "tool_calls" if message.get("tool_calls") else "stop"
        usage = {"prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15}
        head = {"id": "x", "created": 1, "model": "fake-model"}
        if not body.get("stream"):
            return self.reply({**head, "object": "chat.completion", "usage": usage,
                               "choices": [{"index": 0, "message": message, "finish_reason": finish}]})
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        for delta, end in ((message, None), ({}, finish)):
            self.wfile.write(b"data: " + json.dumps({**head, "object": "chat.completion.chunk", "usage": usage, "choices": [
                {"index": 0, "delta": delta, "finish_reason": end}]}).encode() + b"\n\n")
        self.wfile.write(b"data: [DONE]\n\n")

    def reply(self, data):
        out = json.dumps(data).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(out)))
        self.end_headers()
        self.wfile.write(out)


@pytest.mark.parametrize("pinned", [True, False])
def test_a_whole_turn_of_a_bot(home, pinned):
    from hermes_cli.plugins import discover_plugins
    from run_agent import AIAgent

    server = ThreadingHTTPServer(("127.0.0.1", 0), Model)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    url = f"http://127.0.0.1:{server.server_port}/v1"
    Model.seen.clear()
    here = {"provider": "custom", "base_url": url, "api_key": "sk-fake"}
    bot = home / "profiles" / "neo-nisso"
    (bot / "config.yaml").write_text(json.dumps({
        "model": {**here, "default": "fake-model"}, "approvals": {"mode": "off"},
        "auxiliary": {cards.TASK: {**here, "model": "fake-model"}} if pinned else {}}))
    try:
        with bind_profile_scope(bot):
            discover_plugins()
            a = AIAgent(**here, model="fake-model", session_id=KEY, quiet_mode=True, platform="desktop", enabled_toolsets=["terminal"])
            try:
                assert a.run_conversation("What is in this folder, and how large is it?")["final_response"] == "The folder is empty."
            finally:
                a.shutdown_memory_provider()
        cards.settle(20)
    finally:
        server.shutdown()
    assert board() == [("List the folder" if pinned else "What is in this folder, and how large is it?", "done")]
    assert ("small" in Model.seen) is pinned
    with kbc.connect_closing() as c:
        [t] = kb.list_tasks(c)
        assert (kb.latest_summary(c, t.id), t.assignee) == ("The folder is empty.", "neo-nisso")
