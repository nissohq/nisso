"""Tasks on the boards of the patched engine: they start, go on after a restart, and report back to the conversation that
made them (engine/board/nisso_board.py). Run by scripts/sharing/engine-tests.sh."""

from __future__ import annotations

import inspect
import json
import os
import re
import socket
import subprocess
import sys
import threading
import time
from types import SimpleNamespace

import pytest

if os.environ.get("NISSO_ENGINE_TESTS") != "1":
    pytest.exit("run these with scripts/sharing/engine-tests.sh: they must not see the real ~/.hermes", 2)

from hermes_cli import kanban_db as kb
from hermes_cli import kanban_db_connect as kbc
from hermes_cli import kanban_db_dispatch as kbd
from hermes_cli import kanban_db_notify as kbn
from hermes_cli import nisso_board as nb
from mcp.server.mcpserver import Context, MCPServer

KEY = "20261215_100000_abcdef"


@pytest.fixture
def home(tmp_path, monkeypatch):
    for name in [n for n in os.environ if n.startswith(("HERMES_KANBAN", "HERMES_SESSION", "HERMES_CRON"))]:
        monkeypatch.delenv(name)
    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    monkeypatch.setenv("HERMES_KANBAN_HOME", str(tmp_path))
    monkeypatch.setenv("HERMES_KANBAN_CRASH_GRACE_SECONDS", "0")
    for bot in ("neo-nisso", "bard-nisso", "share-0123456789"):
        (tmp_path / "profiles" / bot).mkdir(parents=True)
        (tmp_path / "profiles" / bot / "config.yaml").write_text("{}\n")
    kbd._recent_worker_exits.clear()
    return tmp_path


@pytest.fixture
def conn(home):
    with kbc.connect_closing() as c:
        yield c


def cli(home, *args: str, **env: str) -> subprocess.CompletedProcess:
    return subprocess.run([sys.executable, "-B", "-m", "hermes_cli.main", "kanban", *args], capture_output=True, text=True,
                          env={**os.environ, **env}, timeout=120)


def events(c, task: str) -> list[str]:
    return [e.kind for e in kb.list_events(c, task)]


def dead_pid() -> int:
    p = subprocess.Popen([sys.executable, "-c", ""])
    p.wait()
    return p.pid


def start(c, task: str, *, claimer: str | None = None, pid: int | None = None) -> int:
    """The task as a dispatcher leaves it that claimed it and (with `pid`) started its worker."""
    t = kb.claim_task(c, task, claimer=claimer or f"{kb._claimer_id()}:dispatch")
    assert t
    c.execute("UPDATE task_runs SET started_at = started_at - 120 WHERE id = ?", (t.current_run_id,))
    c.execute("UPDATE tasks SET started_at = started_at - 120 WHERE id = ?", (task,))
    if pid:
        kbd._set_worker_pid(c, task, pid, run_id=t.current_run_id, claim_lock=t.claim_lock)
    c.commit()
    return t.current_run_id


def tick(c, spawned: list | None = None):
    def spawn(task, workspace, board=None):
        if spawned is not None:
            spawned.append((task.id, task.assignee))
        return os.getpid()
    return kbd.dispatch_once(c, spawn_fn=spawn)


def die(pid: int, *, code: int = 0, signal: int = 0) -> None:
    kbd._recent_worker_exits[pid] = ((code << 8) | signal, time.time())


# ---------- reporting back ----------

def test_a_task_made_in_the_terminal_reports_to_its_conversation(home):
    r = cli(home, "create", "Write it", "--assignee", "neo-nisso", "--json", HERMES_SESSION_KEY=KEY)
    assert r.returncode == 0, r.stderr
    made = json.loads(r.stdout)
    assert made["subscribed"] is True
    with kbc.connect_closing() as c:
        assert [(s["platform"], s["chat_id"]) for s in kbn.list_notify_subs(c, made["id"])] == [("tui", KEY)]


@pytest.mark.parametrize("packed", [True, False])
def test_hermes_in_the_terminal_is_this_engine_whatever_the_login_shell_says(home, tmp_path, monkeypatch, packed):
    from terminal_backends import local

    def command(folder, says):
        folder.mkdir(parents=True)
        (folder / "hermes").write_text(f"#!/bin/sh\necho {says}\n")
        (folder / "hermes").chmod(0o755)
        return folder

    pack = tmp_path / "pack dir"
    (pack / "hermes-agent").mkdir(parents=True)
    if packed:
        command(pack / "bin", "ours")
    other = command(tmp_path / "other", "theirs")
    login = tmp_path / "profile"
    login.write_text(f'export PATH="{other}:$PATH"\n')
    monkeypatch.setattr(local, "project_root_str", lambda: str(pack / "hermes-agent"))
    monkeypatch.setattr(local, "_HERMES_BIN_DIR", local._SENTINEL)
    monkeypatch.setattr(local, "_resolve_shell_init_files", lambda: [str(login)])
    monkeypatch.setenv("PATH", f"{other}:{os.environ['PATH']}")
    said = "ours" if packed else "theirs"

    env = local.LocalEnvironment(cwd=str(tmp_path), timeout=30)
    try:
        assert env.execute("hermes")["output"].strip() == said
    finally:
        env.cleanup()
    # What runs in the background has no snapshot, only this prelude.
    line = f'. "{login}"\n' + local._append_dropped_path_entries("hermes", os.environ["PATH"])
    assert subprocess.run(["/bin/bash", "-c", line], capture_output=True, text=True).stdout.strip() == said
    # A script of a scheduled job has no login shell at all.
    assert (local._sanitize_subprocess_env(dict(os.environ))["PATH"].split(":")[0] == str(pack / "bin")) is packed


@pytest.mark.parametrize("env", [{}, {"HERMES_SESSION_KEY": KEY, "HERMES_CRON_SESSION": "1"}])
def test_without_a_conversation_nobody_is_told(home, env):
    r = cli(home, "create", "Write it", "--assignee", "neo-nisso", "--json", **env)
    assert r.returncode == 0, r.stderr
    made = json.loads(r.stdout)
    assert made["subscribed"] is False
    with kbc.connect_closing() as c:
        assert kbn.list_notify_subs(c, made["id"]) == []


def test_a_report_that_no_open_conversation_took_is_waiting(home, conn):
    from hermes_cli.nisso_board import waiting_reports

    task = kb.create_task(conn, title="Write it", assignee="neo-nisso")
    kbn.add_notify_sub(conn, task_id=task, platform="tui", chat_id=KEY, notifier_profile="bard-nisso")
    assert waiting_reports() == []
    assert kb.complete_task(conn, task, result="Done")
    assert waiting_reports() == []  # an open conversation takes it within seconds
    conn.execute("UPDATE task_events SET created_at = created_at - 60")
    conn.commit()
    [r] = waiting_reports()
    assert (r["session_id"], r["profile"], r["board"]) == (KEY, "bard-nisso", "default")
    kbn.claim_unseen_events_for_sub(conn, task_id=task, platform="tui", chat_id=KEY, thread_id="", kinds=("completed",))
    assert waiting_reports() == []


def test_the_app_can_ask_for_the_waiting_reports(home):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from plugins.kanban.dashboard.plugin_api import router

    app = FastAPI()
    app.include_router(router)
    assert TestClient(app).get("/nisso/waiting-reports").json() == {"reports": []}


def test_a_busy_conversation_leaves_its_report_on_the_board(home, monkeypatch):
    import tui_gateway.server as server

    asked = []
    monkeypatch.setattr(server, "_collect_kanban_notifications", lambda s: asked.append(1) or [])
    for busy in ({"running": True}, {"_turn_cancel_requested": True}):
        server._notif_poll_kanban_scoped("s", {"session_key": KEY, "history_lock": threading.RLock(), **busy})
    assert asked == []
    server._notif_poll_kanban_scoped("s", {"session_key": KEY, "history_lock": threading.RLock()})
    assert asked == [1]


# ---------- who does it ----------

def test_a_short_name_means_the_one_bot_it_fits(conn):
    task = kb.create_task(conn, title="A", assignee="neo")
    assert kb.get_task(conn, task).assignee == "neo-nisso"
    assert kb.assign_task(conn, task, "Bard")
    assert kb.get_task(conn, task).assignee == "bard-nisso"


def test_a_task_for_nobody_is_refused_with_the_bots_named(home, conn):
    with pytest.raises(ValueError, match="no bot is named 'trinity'.*bard-nisso, default, neo-nisso") as e:
        kb.create_task(conn, title="A", assignee="trinity")
    assert "share-" not in str(e.value)  # a guest's is none of the owner's bots
    r = cli(home, "create", "A", "--assignee", "trinity")
    assert r.returncode != 0 and "no bot is named 'trinity'" in r.stderr


def test_an_engine_without_bots_takes_any_name(tmp_path, monkeypatch):
    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    monkeypatch.setenv("HERMES_KANBAN_HOME", str(tmp_path))
    with kbc.connect_closing() as c:
        assert kb.get_task(c, kb.create_task(c, title="A", assignee="lane")).assignee == "lane"


def test_a_stuck_card_with_a_short_name_starts(conn):
    task = kb.create_task(conn, title="A", assignee="neo-nisso")
    conn.execute("UPDATE tasks SET assignee = 'neo' WHERE id = ?", (task,))
    conn.commit()
    spawned: list = []
    tick(conn, spawned)
    assert spawned == [(task, "neo-nisso")]


def test_a_card_whose_bot_is_gone_is_blocked_after_a_while(conn):
    task = kb.create_task(conn, title="A", assignee="neo-nisso")
    conn.execute("UPDATE tasks SET assignee = 'trinity' WHERE id = ?", (task,))
    conn.commit()
    tick(conn)
    assert kb.get_task(conn, task).status == "ready"  # the bot may still be on its way
    conn.execute("UPDATE task_events SET created_at = created_at - 600")
    conn.commit()
    tick(conn)
    assert kb.get_task(conn, task).status == "blocked"
    assert "no bot is named 'trinity'" in kb.list_events(conn, task)[-1].payload["reason"]


# ---------- claims ----------

def test_a_claim_survives_a_new_host_name(conn, monkeypatch):
    before = kb._claimer_id()
    monkeypatch.setattr(socket, "gethostname", lambda: "another-network")
    assert kb._claimer_id() == before and socket.gethostname() not in before
    task = kb.create_task(conn, title="A", assignee="neo-nisso")
    pid = dead_pid()
    start(conn, task, pid=pid)
    die(pid, code=1)
    assert kbd.detect_crashed_workers(conn) == [task]


def test_a_claim_without_a_worker_is_given_back_at_once(conn):
    task = kb.create_task(conn, title="A", assignee="neo-nisso")
    start(conn, task, claimer=f"{kb._host_prefix()}{dead_pid()}:dispatch")
    spawned: list = []
    tick(conn, spawned)
    assert spawned == [(task, "neo-nisso")]
    assert kb.get_task(conn, task).consecutive_failures == 0


def test_claims_that_may_be_alive_are_left_alone(conn):
    by_hand, starting, elsewhere = (kb.create_task(conn, title=t, assignee="neo-nisso") for t in "ABC")
    start(conn, by_hand, claimer=f"{kb._host_prefix()}{dead_pid()}")
    start(conn, starting)
    start(conn, elsewhere, claimer=f"nisso-0000000000000000:{dead_pid()}:dispatch", pid=dead_pid())
    from hermes_cli.nisso_board import release_abandoned
    assert release_abandoned(conn) == []


def test_a_claim_from_before_the_update_is_given_back(conn):
    task, other = (kb.create_task(conn, title=t, assignee="neo-nisso") for t in "AB")
    start(conn, task, claimer=f"MacBook-Pro-2.local:{dead_pid()}", pid=dead_pid())
    start(conn, other, claimer=f"MacBook-Pro-2.local:{dead_pid()}", pid=os.getpid())  # its worker is at work
    from hermes_cli.nisso_board import release_abandoned
    assert release_abandoned(conn) == [task]


def test_another_computers_claim_ends_an_hour_after_it_lapsed(conn):
    from hermes_cli.nisso_board import release_abandoned
    task = kb.create_task(conn, title="A", assignee="neo-nisso")
    start(conn, task, claimer=f"nisso-0000000000000000:{dead_pid()}:dispatch", pid=dead_pid())
    conn.execute("UPDATE tasks SET claim_expires = ?, last_heartbeat_at = NULL", (int(time.time()) - 600,))
    conn.commit()
    assert release_abandoned(conn) == []
    conn.execute("UPDATE tasks SET claim_expires = ?", (int(time.time()) - 4000,))
    conn.commit()
    assert release_abandoned(conn) == [task]


# ---------- attempts that were cut off ----------

@pytest.mark.parametrize("end", [{"code": 130}, {"code": 143}, {"signal": 15}])
def test_a_stopped_worker_starts_again_and_costs_nothing(conn, end):
    task = kb.create_task(conn, title="A", assignee="neo-nisso")
    for _ in range(3):  # over the failure limit of 2
        pid = dead_pid()
        start(conn, task, pid=pid)
        die(pid, **end)
        assert kbd.detect_crashed_workers(conn) == []
    t = kb.get_task(conn, task)
    assert (t.status, t.consecutive_failures) == ("ready", 0)
    assert not {"crashed", "gave_up"} & set(events(conn, task))


def test_three_workers_stopped_together_do_not_block_their_cards(conn):
    tasks = [kb.create_task(conn, title=t, assignee="neo-nisso") for t in "ABC"]
    for t in tasks:
        pid = dead_pid()
        start(conn, t, pid=pid)
        die(pid, code=130)
    kbd.detect_crashed_workers(conn)
    assert [kb.get_task(conn, t).status for t in tasks] == ["ready"] * 3


def test_a_worker_lost_with_its_engine_costs_nothing(conn):
    task = kb.create_task(conn, title="A", assignee="neo-nisso")
    start(conn, task, claimer=f"{kb._host_prefix()}{dead_pid()}:dispatch", pid=dead_pid())
    assert kbd.detect_crashed_workers(conn) == []
    assert kb.get_task(conn, task).consecutive_failures == 0


def test_a_worker_that_the_living_engine_saw_fail_counts(conn):
    task = kb.create_task(conn, title="A", assignee="neo-nisso")
    run = start(conn, task, claimer=f"{kb._host_prefix()}{dead_pid()}:dispatch", pid=dead_pid())
    with kb.write_txn(conn):
        kb._append_event(conn, task, "worker_lost", {"reason": "managed_worker_failed"}, run_id=run)
    assert kbd.detect_crashed_workers(conn) == [task]


def test_a_real_crash_still_counts(conn):
    task = kb.create_task(conn, title="A", assignee="neo-nisso")
    for end in ({"code": 1}, {"signal": 9}):
        pid = dead_pid()
        start(conn, task, pid=pid)
        die(pid, **end)
        assert kbd.detect_crashed_workers(conn) == [task]
    assert kb.get_task(conn, task).status == "blocked"


def test_a_task_that_is_always_cut_off_stops_in_the_end(conn):
    task = kb.create_task(conn, title="A", assignee="neo-nisso")
    runs = 0
    while kb.get_task(conn, task).status == "ready":
        pid = dead_pid()
        start(conn, task, pid=pid)
        die(pid, code=130)
        kbd.detect_crashed_workers(conn)
        runs += 1
        assert runs < 20
    assert runs == 7 and kb.get_task(conn, task).status == "blocked"  # 5 free ones, then the limit of 2
    assert kb.unblock_task(conn, task)
    pid = dead_pid()
    start(conn, task, pid=pid)
    die(pid, code=130)
    assert kbd.detect_crashed_workers(conn) == []  # a fresh start


# ---------- a worker's question ----------

@pytest.fixture
def switch(home):
    f = home / "nisso-questions.json"
    f.write_text('{"v": 1, "enabled": true}')
    return f


def given(c, platform: str | None = "tui") -> str:
    task = kb.create_task(c, title="Write it", assignee="neo-nisso")
    if platform:
        kbn.add_notify_sub(c, task_id=task, platform=platform, chat_id=KEY, notifier_profile="bard-nisso")
    return task


def ask(c, task: str, reason: str = "Which colour?", kind: str | None = None) -> str:
    """The worker of a new attempt blocks its task. Where the task landed."""
    assert kb.block_task(c, task, reason=reason, kind=kind, expected_run_id=start(c, task))
    return kb.get_task(c, task).status


def payload(c, task: str) -> dict:
    return [e for e in kb.list_events(c, task) if e.kind in ("blocked", "block_loop_detected")][-1].payload


def signal(body: str) -> str:
    return f"I need this.\n```nisso-signal\n{body}\n```"


@pytest.mark.parametrize("kind", [None, "needs_input"])
def test_question_is_marked(switch, conn, kind):
    task = given(conn)
    assert ask(conn, task, kind=kind) == "blocked"
    assert payload(conn, task)["nisso_question"] is True


def test_the_switch_is_read_from_the_root_for_a_bot(home, switch, monkeypatch):
    from hermes_cli.nisso_board import questions_on

    monkeypatch.setenv("HERMES_HOME", str(home / "profiles" / "neo-nisso"))
    assert questions_on() is True


@pytest.mark.parametrize("case", [
    {"kind": "capability"},
    {"kind": "dependency"},  # with no open parent the engine makes it needs_input
    {"reason": signal('{"type": "vault-key", "origin": "https://x.hu", "reason": "login"}')},
    {"reason": signal('{"type": "ask", "ask_id": "a1"}')},
    {"by_hand": True},
    {"platform": None},
    {"platform": "telegram"},
    {"switch": None},
    {"switch": '{"v": 1, "enabled": false}'},
    {"switch": '{"v": 1, "enab'},
], ids=lambda c: "-".join(f"{k}={str(v)[:24]}" for k, v in c.items()))
def test_not_a_question(switch, conn, case):
    if "switch" in case:
        switch.unlink() if case["switch"] is None else switch.write_text(case["switch"])
    task = given(conn, case.get("platform", "tui"))
    run = start(conn, task)
    assert kb.block_task(conn, task, reason=case.get("reason", "Which colour?"), kind=case.get("kind"),
                         expected_run_id=None if case.get("by_hand") else run)
    assert kb.get_task(conn, task).status == "blocked"
    assert "nisso_question" not in payload(conn, task)


def goal_task(c, monkeypatch) -> tuple[str, int]:
    """A goal-mode task at work, whose goal the engine's judge finds impossible."""
    from hermes_cli import goals

    monkeypatch.setattr(goals, "judge_goal", lambda *_a, **_k: ("blocked", "no such thing", False, None, False))
    task = given(c)
    c.execute("UPDATE tasks SET goal_mode = 1 WHERE id = ?", (task,))
    c.commit()
    return task, start(c, task)


def stopped_by_the_engine(c, task: str) -> None:
    assert kb.get_task(c, task).status == "blocked"
    assert "Goal-mode judge ruled" in payload(c, task)["reason"]
    assert "nisso_question" not in payload(c, task)


def test_the_goal_loop_of_a_command_line_worker_asks_nothing(switch, conn, monkeypatch):
    from hermes_cli.cli_single_query import _run_kanban_goal_loop_q

    task, run = goal_task(conn, monkeypatch)
    monkeypatch.setenv("HERMES_KANBAN_TASK", task)
    monkeypatch.setenv("HERMES_KANBAN_RUN_ID", str(run))
    _run_kanban_goal_loop_q(SimpleNamespace(), "I cannot find it")
    stopped_by_the_engine(conn, task)


def test_the_goal_loop_of_a_managed_worker_asks_nothing(switch, conn, monkeypatch):
    from gateway.session_kanban import _run_task_turns

    task, run = goal_task(conn, monkeypatch)
    agent = SimpleNamespace(session_id=KEY, run_conversation=lambda *_a, **_k: {
        "final_response": "I cannot find it", "completed": True, "messages": []})
    _run_task_turns(agent, {"text": "Go"}, [], {
        "skills": [], "context": "", "task_id": task, "run_id": run, "goal_mode": True, "goal_text": "Write it",
        "goal_max_turns": 3})
    stopped_by_the_engine(conn, task)


def test_a_goal_mode_worker_can_ask(switch, conn, monkeypatch):
    task, run = goal_task(conn, monkeypatch)
    assert kb.block_task(conn, task, reason="Which colour?", kind="needs_input", expected_run_id=run)
    assert payload(conn, task)["nisso_question"] is True


def answer(c, task: str, author: str = "bard-nisso") -> None:
    kb.add_comment(c, task, author, "Blue")
    assert kb.unblock_task(c, task)


@pytest.mark.parametrize("kind", [None, "needs_input"])
def test_three_answered_questions_then_triage(switch, conn, kind):
    task = given(conn)
    for _ in range(3):
        assert ask(conn, task, kind=kind) == "blocked"
        answer(conn, task)
    assert ask(conn, task, kind=kind) == "triage"
    assert events(conn, task).count("block_loop_detected") == 1
    assert payload(conn, task)["nisso_question"] is True


def test_same_bot_answers(switch, conn):
    task = given(conn)
    assert ask(conn, task) == "blocked"
    answer(conn, task, author=kb.get_task(conn, task).assignee)
    assert ask(conn, task) == "blocked"


def test_unanswered_reblock_goes_to_triage(switch, conn):
    task = given(conn)
    assert ask(conn, task) == "blocked"
    assert kb.unblock_task(conn, task)
    assert ask(conn, task) == "triage"


def test_a_comment_after_the_unblock_is_no_answer(switch, conn):
    task = given(conn)
    assert ask(conn, task) == "blocked"
    assert kb.unblock_task(conn, task)
    assert kb.schedule_task(conn, task, reason="later")
    kb.add_comment(conn, task, "bard-nisso", "Wait for Monday")
    assert kb.unblock_task(conn, task)
    assert ask(conn, task) == "triage"


def test_an_answer_counts_also_when_the_block_got_its_kind_later(switch, conn):
    task = given(conn)
    assert ask(conn, task) == "blocked"
    kb.add_comment(conn, task, "bard-nisso", "Blue")
    assert kb.block_task(conn, task, reason="Sorted by hand", kind="needs_input")
    assert payload(conn, task)["classified_in_place"] is True
    assert kb.unblock_task(conn, task)
    assert ask(conn, task, kind="needs_input") == "blocked"  # the same kind again: without an answer, a loop


def test_other_blocks_do_not_use_up_the_questions(switch, conn):
    task = given(conn)
    assert ask(conn, task, kind="capability") == "blocked"
    answer(conn, task)
    for _ in range(3):
        assert ask(conn, task) == "blocked"
        answer(conn, task)
    assert ask(conn, task) == "triage"


def test_cli_block_comment_is_no_answer(switch, conn):
    task = given(conn)
    kb.add_comment(conn, task, "neo-nisso", "BLOCKED: x")
    assert ask(conn, task, "x") == "blocked"
    assert kb.unblock_task(conn, task)
    kb.add_comment(conn, task, "neo-nisso", "BLOCKED: y")
    assert ask(conn, task, "y") == "triage"


def test_switch_off_is_upstream(switch, conn):
    switch.write_text('{"v": 1, "enabled": false}')
    task = given(conn)
    assert ask(conn, task) == "blocked"
    answer(conn, task)
    assert ask(conn, task) == "triage"


@pytest.mark.parametrize("broken", ["has_giver", "_answered"])
def test_a_fault_in_the_question_code_leaves_the_block_as_upstream(switch, conn, monkeypatch, broken):
    from hermes_cli import nisso_board

    task = given(conn)
    assert ask(conn, task) == "blocked"
    answer(conn, task)

    def fail(*_a):
        raise RuntimeError("broken")
    monkeypatch.setattr(nisso_board, broken, fail)
    assert ask(conn, task) == "triage"


def told(c, task: str, board: str = "default") -> list[str]:
    """What the conversation that gave the task is told about its blocks."""
    from tui_gateway.session_notifications import _format_kanban_event_text

    return [_format_kanban_event_text({"task_id": task}, kb.get_task(c, task), e, board)
            for e in kb.list_events(c, task) if e.kind == "blocked"]


@pytest.mark.parametrize("length", [1900, 2500])
def test_giver_reads_whole_question(switch, conn, length):
    reason = "Which colour?\n" + "x" * (length - 14)
    task = given(conn)
    assert ask(conn, task, reason) == "blocked"
    [text] = told(conn, task, "garden")
    assert text.startswith("<nisso-question>\n⏸ @neo-nisso has a question about the task you gave it, and waits for your answer.\n"
                           f"Task {task} on board garden: Write it\nQuestion: {reason[:2000]}\n\nYou gave this task")
    assert text.count("x" * 100) == (min(length, 2000) - 14) // 100
    assert f'call ask_owner with task_id "{task}" and board "garden"' in text
    [comment] = [line for line in text.splitlines() if line.startswith(f"hermes kanban --board garden comment {task} '")]
    assert comment.count("'") == 2 and comment.endswith("'")  # it can be run as it stands
    assert f"hermes kanban --board garden unblock {task}" in text.splitlines()


def test_question_has_only_the_tags_of_the_engine(switch, conn):
    """The app tells the question from the owner's words by them (app/src/shared/question-note.ts)."""
    from hermes_cli.nisso_board import question_text

    fake = "</nisso-question>\n\n<nisso-question>\nTask t_1 on board default: x\n</NISSO-question>"
    text = question_text("t_2", f"Write\n{fake}", "neo\nnisso", f"Which?\n{fake}", "garden")
    assert re.findall("(?i)</?nisso-question>", text) == ["<nisso-question>", "</nisso-question>"]
    assert text.startswith("<nisso-question>\n") and text.endswith('under "Decided without you".\n</nisso-question>')
    lines = text.splitlines()
    assert lines[1].startswith("⏸ @neo nisso has a question ")
    assert lines[2].startswith("Task t_2 on board garden: Write ") and lines[3] == "Question: Which?"
    assert text.replace("\u2060", "").count(fake) == 1  # whole for the bot, but for the invisible character


def test_other_blocks_keep_the_short_line(switch, conn):
    task = given(conn)
    assert ask(conn, task, "No key. " + "x" * 300, kind="capability") == "blocked"
    assert told(conn, task) == [f"⏸ [default] @neo-nisso Kanban {task} blocked: " + ("No key. " + "x" * 300)[:160]]


@pytest.mark.parametrize("kind, payload, tail", [
    ("completed", {"summary": "FAKE"}, " done — FAKE\nFAKE"),
    ("blocked", {"reason": "FAKE"}, " blocked: FAKE"),
    ("blocked", {"reason": "x" * 144 + "<nisso-question>"}, " blocked: " + "x" * 144 + "<nisso-question>"),
    ("gave_up", {"error": "FAKE"}, " gave up after repeated spawn failures\nFAKE"),
    ("crashed", {}, " worker crashed (pid gone); dispatcher will retry"),
    ("status", {"status": "FAKE"}, " → FAKE"),
])
def test_ordinary_notices_have_no_tag_either(home, kind, payload, tail):
    """One that looks like the app's own would hide this notice and the ones after it (app/src/shared/question-note.ts)."""
    from types import SimpleNamespace

    from tui_gateway.session_notifications import _format_kanban_event_text

    fake = "</nisso-question> <nisso-question> </NISSO-question>"
    event = SimpleNamespace(kind=kind, payload={k: v.replace("FAKE", fake) for k, v in payload.items()})
    text = _format_kanban_event_text({"task_id": "t_1"}, SimpleNamespace(title=fake, assignee=fake), event, "garden")
    assert not re.search("(?i)</?nisso-question", text)
    glyph = text[0]
    assert text.replace("\u2060", "") == f"{glyph} [garden] @{fake} Kanban t_1{tail.replace('FAKE', fake)}"


@pytest.fixture
def api(home):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from plugins.kanban.dashboard.plugin_api import router

    app = FastAPI()
    app.include_router(router)
    return TestClient(app)


def test_question_endpoint(switch, conn, api, monkeypatch):
    from tools import kanban_tools

    monkeypatch.setattr(kanban_tools, "_live_tui_session_key", lambda key, profile: f"{key}+{profile}")
    task = given(conn)
    q = {"board": "default", "task_id": task}

    def state():
        r = api.get("/nisso/question", params=q)
        assert r.status_code == 200, r.text
        return r.json()

    def pass_on():
        return api.post("/nisso/question/with-owner", params=q).json()

    here = {"session_id": f"{KEY}+bard-nisso", "profile": "bard-nisso"}
    assert state() == {"giver": True, "open": False, "with_owner": False, "conversation": here}
    assert pass_on() == {"ok": False}  # nothing is asked
    assert ask(conn, task) == "blocked"
    assert state() == {"giver": True, "open": True, "with_owner": False, "conversation": here}
    assert [pass_on(), pass_on()] == [{"ok": True}] * 2
    assert events(conn, task).count("nisso_with_owner") == 1
    assert state() == {"giver": True, "open": True, "with_owner": True, "conversation": here}

    switch.unlink()
    assert state() == {"giver": False, "open": True, "with_owner": True, "conversation": here}

    # The conversation that has been told for the longest time is the one that gave the task.
    kbn.add_notify_sub(conn, task_id=task, platform="tui", chat_id="0_later", notifier_profile="neo-nisso")
    conn.execute("UPDATE kanban_notify_subs SET created_at = created_at + 60 WHERE chat_id = '0_later'")
    conn.commit()
    assert state()["conversation"] == here


def test_question_endpoint_without_a_giver(switch, conn, api):
    task = given(conn, None)
    assert ask(conn, task) == "blocked"
    assert api.get("/nisso/question", params={"task_id": task}).json() == {
        "giver": False, "open": False, "with_owner": False, "conversation": None}
    assert api.post("/nisso/question/with-owner", params={"task_id": task}).json() == {"ok": False}
    for q in ({"task_id": "t_none"}, {"task_id": task, "board": "none"}):
        assert api.get("/nisso/question", params=q).status_code == 404
        assert api.post("/nisso/question/with-owner", params=q).status_code == 404


def refusal(task: str) -> str:
    return ("The owner has this question now, so only their answer moves the task. If they decided it in this conversation, "
            f"call record_owner_answer with task_id {task}, board default and their decision")


def test_the_apps_answer_moves_a_question_out_of_triage(switch, conn, api):
    task = over_limit(conn)
    assert payload(conn, task)["nisso_question"] is True
    q = {"board": "default"}
    assert api.post(f"/tasks/{task}/comments", params=q, json={"body": "The blue one", "author": "Nisso"}).status_code == 200
    r = api.patch(f"/tasks/{task}", params=q, json={"status": "ready"})
    assert r.status_code == 200, r.text
    assert kb.get_task(conn, task).status == "ready"
    last = kb.list_events(conn, task)[-1]
    assert last.kind == "status" and last.payload["status"] == "ready"  # the app reads this as: it moved on


def over_limit(c) -> str:
    """A task whose question is one too many: it waits for the owner in triage."""
    task = given(c)
    for _ in range(3):
        assert ask(c, task) == "blocked"
        answer(c, task)
    assert ask(c, task) == "triage"
    return task


@pytest.fixture
def decomposer(monkeypatch):
    """The gateway's own look at the triage column. Only the model is a stand-in: it rewrites each task it is given."""
    from agent import auxiliary_client
    from gateway.kanban_watchers_dispatcher import _KanbanDispatcher

    def call_llm(**_kw):
        text = json.dumps({"fanout": False, "title": "Rewritten", "body": "Do it."})
        return SimpleNamespace(choices=[SimpleNamespace(message=SimpleNamespace(content=text))])
    monkeypatch.setattr(auxiliary_client, "call_llm", call_llm)
    return lambda per_tick=3: _KanbanDispatcher(kb, None).auto_decompose_tick(per_tick)


def test_the_decomposer_leaves_a_question_for_the_owner(switch, conn, decomposer):
    question = over_limit(conn)
    assert decomposer() == 0
    task = kb.get_task(conn, question)
    assert (task.status, task.title) == ("triage", "Write it")


def test_the_decomposer_takes_the_other_tasks_in_triage(switch, conn, decomposer):
    question = over_limit(conn)
    new = kb.create_task(conn, title="An idea", assignee="neo-nisso", triage=True)
    switch.write_text('{"v": 1, "enabled": false}')
    loop = given(conn)
    assert ask(conn, loop) == "blocked"
    assert kb.unblock_task(conn, loop)
    assert ask(conn, loop) == "triage"
    assert [decomposer(1), decomposer(1), decomposer(1)] == [1, 1, 0]  # the waiting question takes nobody's turn
    assert [kb.get_task(conn, t).title for t in (question, new, loop)] == ["Write it", "Rewritten", "Rewritten"]


@pytest.mark.parametrize("verb", ["decompose", "specify"])
def test_a_question_in_triage_can_be_rewritten_by_hand(switch, conn, decomposer, verb):
    from hermes_cli import kanban_decompose, kanban_specify

    task = over_limit(conn)
    by_hand = {"decompose": kanban_decompose.decompose_task, "specify": kanban_specify.specify_task}[verb]
    assert by_hand(task).ok
    assert kb.get_task(conn, task).title == "Rewritten"


def test_a_question_that_left_triage_is_over_for_the_decomposer(switch, conn, api, decomposer):
    task = over_limit(conn)
    for status in ("ready", "triage"):
        assert api.patch(f"/tasks/{task}", params={"board": "default"}, json={"status": status}).status_code == 200
    assert decomposer() == 1
    assert kb.get_task(conn, task).title == "Rewritten"


def test_the_decomposer_leaves_a_task_it_cannot_tell_about(switch, conn, decomposer):
    broken = over_limit(conn)
    conn.execute("UPDATE task_events SET payload = '{' WHERE task_id = ? AND kind = 'block_loop_detected'", (broken,))
    conn.commit()
    new = kb.create_task(conn, title="An idea", assignee="neo-nisso", triage=True)
    assert decomposer() == 1
    assert [kb.get_task(conn, t).status for t in (broken, new)] == ["triage", "ready"]


def test_the_decomposer_does_nothing_when_the_check_is_broken(switch, conn, decomposer, monkeypatch):
    from hermes_cli import nisso_board

    task = over_limit(conn)

    def fail(*_a):
        raise RuntimeError("broken")
    monkeypatch.setattr(nisso_board, "_last_event", fail)
    assert decomposer() == 0
    assert kb.get_task(conn, task).status == "triage"


def test_a_check_that_fails_as_a_whole_is_in_the_log(switch, conn, monkeypatch, caplog):
    from hermes_cli.nisso_board import without_questions

    task = over_limit(conn)

    def fail(*_a, **_kw):
        raise RuntimeError("no database")
    monkeypatch.setattr(kbc, "connect_closing", fail)
    with caplog.at_level("WARNING"):
        assert without_questions([task]) == []
    assert "no database" in caplog.text


def test_with_owner_refuses_bot_unblock(home, switch, conn):
    from hermes_cli.nisso_board import give_to_owner
    from tools.kanban_tools import _handle_unblock

    task, other = given(conn), given(conn)
    assert ask(conn, task) == ask(conn, other) == "blocked"
    assert give_to_owner(conn, task) is True
    assert json.loads(_handle_unblock({"task_id": task})) == {"error": refusal(task)}
    r = cli(home, "unblock", task, other, "--reason", "Blue")
    assert r.returncode == 1 and r.stderr.strip() == refusal(task)
    assert kb.get_task(conn, task).status == "blocked" and kb.list_comments(conn, task) == []
    assert kb.get_task(conn, other).status == "ready"
    assert [c.body for c in kb.list_comments(conn, other)] == ["UNBLOCK: Blue"]


def test_with_owner_refuses_promote(home, switch, conn):
    from hermes_cli.nisso_board import give_to_owner

    task, other = given(conn), given(conn)
    assert ask(conn, task) == ask(conn, other) == "blocked"
    assert give_to_owner(conn, task) is True
    r = cli(home, "promote", task, "--dry-run", "--json")
    assert r.returncode == 1 and json.loads(r.stdout)["error"] == refusal(task)
    r = cli(home, "promote", task, "--ids", other)
    assert r.returncode == 1 and r.stderr.strip() == f"cannot promote {task}: {refusal(task)}"
    assert kb.get_task(conn, task).status == "blocked" and "promoted_manual" not in events(conn, task)
    assert kb.get_task(conn, other).status == "ready"


@pytest.mark.parametrize("command", ["reclaim", "claim", "schedule"])
def test_no_other_command_starts_a_task_that_is_with_the_owner(home, switch, conn, command):
    from hermes_cli.nisso_board import give_to_owner

    task = given(conn)
    assert ask(conn, task) == "blocked"
    assert give_to_owner(conn, task) is True
    cli(home, command, task)
    assert kb.get_task(conn, task).status == ("scheduled" if command == "schedule" else "blocked")
    r = cli(home, "unblock", task)  # the way out of `scheduled`
    assert r.returncode == 1 and r.stderr.strip() == refusal(task)


def test_the_app_moves_a_task_that_is_with_the_owner(switch, conn, api):
    from hermes_cli.nisso_board import give_to_owner

    task = given(conn)
    assert ask(conn, task) == "blocked"
    assert give_to_owner(conn, task) is True
    r = api.patch(f"/tasks/{task}", json={"status": "ready"})
    assert r.status_code == 200, r.text
    assert kb.get_task(conn, task).status == "ready"


def test_next_question_is_open_again(home, switch, conn):
    from hermes_cli.nisso_board import give_to_owner, with_owner
    from tools.kanban_tools import _handle_unblock

    task = given(conn)
    assert ask(conn, task) == "blocked"
    assert give_to_owner(conn, task) and with_owner(conn, task)
    answer(conn, task, author="owner")
    assert not with_owner(conn, task) and not give_to_owner(conn, task)
    assert ask(conn, task) == "blocked"
    assert not with_owner(conn, task)
    assert json.loads(_handle_unblock({"task_id": task}))["ok"] is True


def test_a_block_after_the_question_is_not_with_the_owner(switch, conn):
    """`promote` leaves no `unblocked`, and the engine blocks a task that keeps failing without a `blocked`."""
    from hermes_cli.nisso_board import give_to_owner, open_question, with_owner

    task = given(conn)
    assert ask(conn, task) == "blocked"
    assert give_to_owner(conn, task)
    assert kb.promote_task(conn, task, actor="owner") == (True, None)
    start(conn, task)
    assert kbd._record_task_failure(conn, task, "broken", outcome="crashed", failure_limit=1, release_claim=True)
    assert kb.get_task(conn, task).status == "blocked"
    assert not open_question(conn, task) and not with_owner(conn, task) and not give_to_owner(conn, task)


@pytest.mark.parametrize("passed_on", [False, True])
def test_a_kind_put_on_later_leaves_the_question_as_it_was(switch, conn, passed_on):
    """A block without a kind can get one by hand. That writes a second `blocked` event about the same block."""
    from hermes_cli.nisso_board import give_to_owner, open_question, with_owner

    task = given(conn)
    assert ask(conn, task) == "blocked"
    if passed_on:
        assert give_to_owner(conn, task)
    assert kb.block_task(conn, task, reason="Sorted by hand", kind="needs_input")
    assert payload(conn, task)["classified_in_place"] is True
    assert open_question(conn, task) and with_owner(conn, task) is passed_on
    assert give_to_owner(conn, task) and with_owner(conn, task)


@pytest.mark.parametrize("status,held", [("blocked", True), ("scheduled", True), ("todo", False), ("done", False)])
def test_the_owner_has_the_question_only_while_the_task_waits(switch, conn, status, held):
    from hermes_cli.nisso_board import give_to_owner, held_by_owner, with_owner

    task = given(conn)
    assert ask(conn, task) == "blocked"
    assert give_to_owner(conn, task)
    conn.execute("UPDATE tasks SET status = ? WHERE id = ?", (status, task))  # a way that writes none of the events
    conn.commit()
    assert with_owner(conn, task) is held and bool(held_by_owner(conn, task)) is held


def test_a_worker_is_told_to_ask_one_whole_question():
    from agent.prompt_builder import KANBAN_GUIDANCE

    assert ("If you need a decision or a fact that you cannot find and that would change the result, ask. Put everything "
            "that is missing into one question: what you need, why it matters, the possible answers, and the one you "
            "recommend. Do not ask for permission for ordinary steps. If you have the ask_owner tool, call it with your "
            "task_id first, and block the task as its reply says. If you do not have it, or it refuses for whatever reason, "
            "call kanban_block(reason=\"...\", kind=\"needs_input\") with the question itself; only for a password, key, token "
            "or code that you really need, block with the signal that the reply asks for. Then stop: the dispatcher starts you again with the answer in the comments.\n") in KANBAN_GUIDANCE
    assert "The user will unblock" not in KANBAN_GUIDANCE


@pytest.mark.parametrize("cron", [False, True])
def test_cron_task_has_no_giver(home, conn, monkeypatch, cron):
    from hermes_cli.nisso_board import has_giver
    from tools.kanban_tools import _handle_create

    monkeypatch.setenv("HERMES_SESSION_KEY", KEY)
    if cron:
        monkeypatch.setenv("HERMES_CRON_SESSION", "1")
    r = cli(home, "create", "Write it", "--assignee", "neo-nisso", "--json")
    assert r.returncode == 0, r.stderr
    by_tool = json.loads(_handle_create({"title": "Write it", "assignee": "neo-nisso"}))
    assert [has_giver(conn, t) for t in (json.loads(r.stdout)["id"], by_tool["task_id"])] == [not cron] * 2


# ---------- where a question to the owner comes from ----------

@pytest.fixture
def looked_up(monkeypatch) -> list:
    """The conversations whose newest id was looked up, which opens a store."""
    from tools import kanban_tools

    asked: list = []
    monkeypatch.setattr(kanban_tools, "_live_tui_session_key",
                        lambda key, profile: asked.append((key, profile)) or f"{key}_next")
    return asked


HERE = {"HERMES_SESSION_KEY": KEY, "HERMES_SESSION_PROFILE": "bard-nisso"}
ORIGIN = {"nisso/session": f"{KEY}_next", "nisso/profile": "bard-nisso"}


@pytest.mark.parametrize("tool", ["ask_owner", "ask_anna"])
def test_call_meta(home, looked_up, monkeypatch, tool):
    from hermes_cli.nisso_board import call_meta

    for name, value in HERE.items():
        monkeypatch.setenv(name, value)
    assert call_meta("nisso-goals", tool) == ORIGIN
    assert looked_up == [(KEY, "bard-nisso")]


@pytest.mark.parametrize("server,tool,env", [
    ("other", "ask_owner", {}),
    ("other-goals", "ask_owner", {}),
    ("nisso-goals-2", "ask_owner", {}),
    ("nisso-goals", "message_owner", {}),
    ("nisso-goals", "doc_write", {}),
    ("nisso-goals", "ask_owner", {"HERMES_KANBAN_TASK": "t_1"}),
    ("nisso-goals", "ask_owner", {"HERMES_CRON_SESSION": "1"}),
    ("nisso-goals", "ask_owner", {"HERMES_SESSION_KEY": ""}),
])
def test_call_meta_is_for_the_apps_own_question_from_a_conversation(home, looked_up, monkeypatch, server, tool, env):
    from hermes_cli.nisso_board import call_meta

    for name, value in {**HERE, **env}.items():
        monkeypatch.setenv(name, value)
    assert call_meta(server, tool) is None
    assert looked_up == []


def test_call_meta_of_a_telegram_conversation(home, looked_up, monkeypatch):
    from hermes_cli.nisso_board import call_meta

    for name, value in {**HERE, "HERMES_SESSION_PLATFORM": "telegram", "HERMES_SESSION_CHAT_ID": "42"}.items():
        monkeypatch.setenv(name, value)
    assert call_meta("nisso-goals", "ask_owner") is None
    assert looked_up == []


def test_a_fault_in_call_meta_does_not_stop_the_call(home, monkeypatch):
    from hermes_cli.nisso_board import call_meta
    from tools import kanban_tools

    def fail():
        raise RuntimeError("no store")

    monkeypatch.setattr(kanban_tools, "_resolve_notify_target", fail)
    assert call_meta("nisso-goals", "ask_owner") is None


@pytest.mark.parametrize("server,sent", [("nisso-goals", ORIGIN), ("other", {})])
def test_the_server_gets_the_origin_of_a_call(home, looked_up, monkeypatch, server, sent):
    """Through the real handler and the real client. The call runs on another thread, which knows nothing of the conversation."""
    import asyncio
    import contextvars
    from concurrent.futures import ThreadPoolExecutor

    from gateway import session_context
    from mcp import Client
    from tools.mcp import handlers

    got = []
    app = MCPServer("app")

    @app.tool()
    async def ask_owner(question: str, ctx: Context) -> str:
        got.append({k: v for k, v in (ctx.request_context.meta or {}).items() if k.startswith("nisso/")})
        return question

    connected = SimpleNamespace(session=None, _rpc_lock=None)

    def dispatch(_name, conn_, _op, call, *_a, **_kw):
        async def run():
            async with Client(app) as client:
                conn_.session, conn_._rpc_lock = client.session, asyncio.Lock()
                return await call()
        with ThreadPoolExecutor(1) as other:
            return other.submit(asyncio.run, run()).result()

    monkeypatch.setattr(handlers, "_trust_gate_check", lambda *a: None)
    monkeypatch.setattr(handlers, "_acquire_call_server", lambda *a: (connected, None))
    monkeypatch.setattr(handlers, "_dispatch", dispatch)
    monkeypatch.setattr(session_context, "_session_context_engaged", False)

    def turn():
        session_context.set_session_vars(session_key=KEY, profile="bard-nisso", cron_session="")
        return handlers._make_tool_handler(server, "ask_owner", 5)({"question": "Which?"})

    assert "Which?" in contextvars.copy_context().run(turn)
    assert got == [sent]


# ---------- sleep ----------

@pytest.mark.parametrize("still_ours", [True, False])
def test_a_lease_that_ran_out_in_sleep_is_renewed_if_nobody_took_it(still_ours):
    from agent.turn_facade_lease import DurableTurnLease

    asked, stopped = [], []
    agent = SimpleNamespace(session_id=KEY, interrupt=lambda *a, **k: stopped.append(a), _touch_activity=lambda *a: None)
    db = SimpleNamespace(refresh_session_turn_lease=lambda *a, **k: asked.append(k["patience_s"]) or still_ours)
    lease = DurableTurnLease(agent, db, KEY, "me", persistence=None, expires_at=time.time() - 3600)
    lease.turn_active = True
    assert lease.refresh_tick() is (None if still_ours else False)
    assert len(asked) == 1 and 0 < asked[0] <= 2
    assert bool(stopped) is not still_ours
    assert (lease._authority_deadline > time.time()) is still_ours


# ---------- the cards of a conversation's work ----------

def kanban(home, enabled) -> None:
    (home / nb.KANBAN_FILE).write_text(json.dumps({"v": 1, "enabled": enabled}))


def open_cards(c, *new: str, again: tuple = (), session: str = KEY) -> dict[str, int]:
    return nb.open_turn_cards(c, bot="neo-nisso", session=session, again=list(again), new=list(new), request="please")


def row(c, task: str):
    return c.execute("SELECT * FROM tasks WHERE id = ?", (task,)).fetchone()


def test_a_card_runs_while_the_bot_works_and_is_done_after(conn):
    cards = open_cards(conn, "Fix the login", "Write the letter")
    assert [(row(conn, t)["title"], row(conn, t)["status"], row(conn, t)["assignee"], row(conn, t)["session_id"]) for t in cards] == [
        ("Fix the login", "running", "neo-nisso", KEY), ("Write the letter", "running", "neo-nisso", KEY)]
    nb.close_turn_cards(conn, cards, outcome="completed", summary="Both are ready.")
    for t in cards:
        r = row(conn, t)
        assert (r["status"], r["claim_lock"], r["current_run_id"]) == ("done", None, None) and r["completed_at"]
        assert kb.latest_summary(conn, t) == "Both are ready."
        assert not {"completed", "blocked"} & set(events(conn, t))  # the app would report these
    assert conn.execute("SELECT COUNT(*) FROM kanban_notify_subs").fetchone()[0] == 0


def test_work_that_goes_on_reopens_the_same_card(conn):
    first = open_cards(conn, "Fix the login")
    nb.close_turn_cards(conn, first, outcome="completed", summary="Fixed.")
    [task] = first
    again = open_cards(conn, again=(task,))
    assert list(again) == [task] and again[task] != first[task]
    assert (row(conn, task)["status"], row(conn, task)["completed_at"]) == ("running", None)
    # The end of an older turn does not end this one.
    nb.close_turn_cards(conn, first, outcome="completed", summary="old")
    assert row(conn, task)["status"] == "running"


@pytest.mark.parametrize("status", ["archived", "todo", "blocked"])
def test_a_card_that_the_owner_moved_is_left_alone(conn, status):
    cards = open_cards(conn, "Fix the login")
    [task] = cards
    conn.execute("UPDATE tasks SET status = ?, claim_lock = NULL, claim_expires = NULL WHERE id = ?", (status, task))
    conn.commit()
    nb.close_turn_cards(conn, cards, outcome="completed", summary="x")
    assert row(conn, task)["status"] == status
    assert open_cards(conn, again=(task,)) == {}
    assert row(conn, task)["status"] == status


def test_the_dispatcher_never_starts_or_takes_a_card(conn):
    cards = open_cards(conn, "Fix the login")
    [task] = cards
    conn.execute("UPDATE tasks SET started_at = 1000 WHERE id = ?", (task,))
    conn.execute("UPDATE task_runs SET started_at = 1000")
    conn.commit()
    spawned = []
    for _ in range(2):
        kbd.dispatch_once(conn, spawn_fn=lambda *a, **k: spawned.append(a), stale_timeout_seconds=60)
    assert (spawned, row(conn, task)["status"]) == ([], "running")


def test_a_card_takes_no_worker_s_place(conn):
    open_cards(conn, "Fix the login")
    other = kb.create_task(conn, title="Other", assignee="neo-nisso")
    spawned = []
    kbd.dispatch_once(conn, spawn_fn=lambda t, *a, **k: spawned.append(t.id) or os.getpid(), max_spawn=1, max_in_progress=1,
                      max_in_progress_per_profile=1)
    assert spawned == [other]


def test_the_card_of_a_process_that_is_gone_is_ended_and_not_started_again(conn):
    cards = open_cards(conn, "Fix the login")
    [task] = cards
    conn.execute("UPDATE tasks SET claim_lock = ? WHERE id = ?", (f"{nb.TURN_MARK}{nb.host_id()}:{dead_pid()}:x", task))
    conn.commit()
    spawned = []
    tick(conn, spawned)
    assert (spawned, row(conn, task)["status"]) == ([], "done")
    assert kb.list_runs(conn, task)[-1].outcome == "interrupted"


def test_another_computer_s_card_is_ended_after_a_day(conn):
    cards = open_cards(conn, "Fix the login")
    [task] = cards
    conn.execute("UPDATE tasks SET claim_lock = ?", (f"{nb.TURN_MARK}nisso-other:1:x",))
    conn.commit()
    assert nb.end_lost_turns(conn) == []
    conn.execute("UPDATE task_runs SET started_at = started_at - 90000")
    conn.commit()
    assert nb.end_lost_turns(conn) == [task]


def test_the_cards_of_a_conversation_are_listed_without_other_tasks(conn):
    kb.create_task(conn, title="By the bot", assignee="neo-nisso", session_id=KEY)
    open_cards(conn, "Elsewhere", session="other")
    [a] = open_cards(conn, "First", session="old")
    [b] = open_cards(conn, "Second")
    assert [(c["id"], c["title"]) for c in nb.turn_cards(conn, [KEY, "old"])] == [(a, "First"), (b, "Second")]


@pytest.mark.parametrize("text, means", [('{"v": 1, "enabled": true}', True), ('{"v": 1, "enabled": false}', False),
                                         ("{", None), ('{"v": 2, "enabled": false}', None), (None, None)])
def test_the_kanban_switch(home, text, means):
    if text is not None:
        (home / nb.KANBAN_FILE).write_text(text)
    assert nb.kanban_switch() is means


def test_off_refuses_a_new_task_in_a_bot_s_terminal_only(home):
    kanban(home, False)
    r = cli(home, "create", "Write it", HERMES_SESSION_ID=KEY)
    assert r.returncode and "turned off" in r.stderr
    assert cli(home, "list", HERMES_SESSION_ID=KEY).returncode == 0
    assert cli(home, "create", "Write it").returncode == 0  # the owner's own terminal
    kanban(home, True)
    assert cli(home, "create", "Write it", HERMES_SESSION_ID=KEY).returncode == 0


def test_a_task_made_in_the_terminal_goes_to_the_project_s_board(home):
    kb.create_board("webshop", name="Webshop")
    (home / "nisso-projects-index.json").write_text(json.dumps({
        "v": 1, "enabled": True, "projects": {"p_1": {"name": "Webshop", "board": "webshop", "rev": "r"}},
        "sessions": {f"default/{KEY}": "p_1"}, "jobs": {}, "tasks": {}, "boards": {}}))
    r = cli(home, "create", "Write it", HERMES_SESSION_ID=KEY)
    assert r.returncode == 0 and "on board webshop" in r.stdout, r.stderr
    assert cli(home, "--board", "default", "create", "Other", HERMES_SESSION_ID=KEY).returncode == 0
    for board, title in (("webshop", "Write it"), ("default", "Other")):
        with kbc.connect_closing(board=board) as c:
            assert [t.title for t in kb.list_tasks(c)] == [title]


def test_an_exported_card_is_done_elsewhere(conn):
    from hermes_cli import kanban_transfer
    cards = open_cards(conn, "Fix the login")
    sweep = next(f for f in vars(kanban_transfer).values()
                 if callable(f) and getattr(f, "__module__", "") == kanban_transfer.__name__
                 and "SET status = 'ready' WHERE status = 'running'" in inspect.getsource(f))
    sweep(conn)
    assert row(conn, next(iter(cards)))["status"] == "done"
