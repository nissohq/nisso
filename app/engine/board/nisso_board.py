"""What the built-in engine does more than upstream for the tasks on its boards (patched in at pack build, pack_helpers.py
`patch-board`; copied to hermes_cli/nisso_board.py).

- A task made from a conversation reports back there, whichever way it was made (`report_back`, `waiting_reports`).
- A task goes only to a bot that exists (`resolve_assignee`, `spawnable_assignee`).
- A claim names this computer by an id that stays the same on every network (`host_id`).
- An attempt that was cut off from outside (a restart, an update, a shutdown) is not the task's failure: it starts again,
  and the failure limit does not count it (`mark_interrupted`, `release_abandoned`).
- A worker's question to the bot that gave the task is told apart from other blocks, and a task may ask more than once
  (`is_question`, `block_history`). Only with the app's switch on (`questions_on`). That bot reads the whole question and
  how to answer it (`question_text`), until the owner has it (`give_to_owner`, `held_by_owner`). The question over the
  limit waits for the owner in triage, where the engine would go on with the task by itself (`without_questions`).
- A question to the owner tells the app which conversation it came from (`call_meta`).
- `hermes` in a bot's terminal is this engine and not another install of the owner's (`command_dir`).
- What a bot works on in a conversation has a card too, which no worker ever starts on (`open_turn_cards`; the
  `nisso_projects` plugin says when). With the app's switch off a bot makes no new task (`refused`).
"""

from __future__ import annotations

import functools
import hashlib
import json
import logging
import os
import re
import sqlite3
import sys
import time
from pathlib import Path
from typing import Any, Iterable, Optional

log = logging.getLogger(__name__)

HOST_PREFIX = "nisso-"
DISPATCH_MARK = ":dispatch"
# Cut-off attempts in a row that are free. After these each one counts: the task itself may be what brings the engine down.
INTERRUPTED_LIMIT = 5
# Ends of a worker that was told to stop: exit 128+signal, or the signal itself (HUP, INT, TERM).
STOP_SIGNALS = frozenset({1, 2, 15})
# A worker writes its own pid on the card when it starts; only a claim older than this without one is abandoned.
SPAWN_GRACE_SECONDS = 60
# A claim of a computer whose processes cannot be seen from here is over when it lapsed this long ago.
FOREIGN_CLAIM_SECONDS = 3600
# How long a task waits for a bot that does not exist (it may still be arriving, e.g. from the other machine).
MISSING_BOT_SECONDS = 300
# The conversation that is open gets its report from its own poller, every 5 s; only what that left is waiting.
REPORT_GRACE_SECONDS = 15
# Events that a conversation is told about with a turn (tui_gateway/session_notifications.py, _KANBAN_EVENT_FORMATTERS).
REPORT_KINDS = ("completed", "blocked", "gave_up", "crashed", "timed_out", "status")
# The app's switch, in the root engine home: {"v": 1, "enabled": true}.
QUESTIONS_FILE = "nisso-questions.json"
# The app's other switch, in the same form: the whole kanban.
KANBAN_FILE = "nisso-kanban.json"
# The claim of a card that stands for a conversation's work: `turn:<computer>:<pid>:<birth of the process>`. Like no other
# claim, so the engine takes it for another computer's, and the patched places know it by this.
TURN_MARK = "turn:"
# Such a card for good, whatever its state.
TURN_KEY = "nisso-turn:"
# No lease: the process that holds it is asked instead.
TURN_EXPIRES = 10 * 365 * 86400
# The card of a computer whose processes cannot be seen from here is over after this long.
FOREIGN_TURN_SECONDS = 86400
# Questions a task may ask; the next one goes to triage, where the owner gets it.
QUESTION_LIMIT = 3
# The longest question text that the giver is shown.
QUESTION_CHARS = 2000
# The app's signal in a block reason (app/src/shared/signals.ts, SIGNAL_FENCE): something only the owner can settle.
SIGNAL = re.compile(r"```nisso-signal[ \t]*\r?\n.*?```", re.DOTALL)
# The app's own MCP server in a bot's config (app/src/shared/coexist.ts, appMcp), and how its tools that ask the owner begin:
# `ask_owner` and its older name with the owner's own (app/src/main/mcp/inbox-tools.ts).
APP_SERVER = "nisso-goals"
ASK_TOOLS = "ask_"


def _kb():
    from hermes_cli import kanban_db
    return kanban_db


# ---------- this computer ----------

def _machine_uuid() -> str:
    if sys.platform == "darwin":
        import ctypes

        class Timespec(ctypes.Structure):
            _fields_ = [("tv_sec", ctypes.c_long), ("tv_nsec", ctypes.c_long)]

        raw = (ctypes.c_ubyte * 16)()
        if ctypes.CDLL(None).gethostuuid(raw, ctypes.byref(Timespec(5, 0))) == 0:
            return bytes(raw).hex()
        return ""
    for name in ("/etc/machine-id", "/var/lib/dbus/machine-id"):
        try:
            if text := Path(name).read_text(encoding="ascii").strip():
                return text
        except (OSError, ValueError):
            continue
    return ""


@functools.lru_cache(maxsize=1)
def host_id() -> str:
    """The host part of a claim. The host name is not it: on a Mac that changes with the network, and the claims made
    under the old one could then never be judged."""
    try:
        uuid = _machine_uuid()
    except Exception:
        uuid = ""
    if not uuid:
        import socket
        uuid = socket.gethostname() or "unknown"
    return HOST_PREFIX + hashlib.sha256(uuid.encode()).hexdigest()[:16]


def dispatch_claimer() -> str:
    """The dispatcher's claim. Marked, since a claim made by hand (`kanban claim`) outlives the command that made it."""
    return _kb()._claimer_id() + DISPATCH_MARK


def _lock_pid(lock: Optional[str]) -> Optional[int]:
    parts = str(lock or "").removesuffix(DISPATCH_MARK).rsplit(":", 1)
    return int(parts[1]) if len(parts) == 2 and parts[1].isdigit() else None


def _claimer_gone(lock: Optional[str]) -> bool:
    pid = _lock_pid(lock)
    return pid is not None and pid != os.getpid() and not _kb()._pid_alive(pid)


# ---------- the command line ----------

def command_dir(repo: Path) -> Optional[Path]:
    """The folder of this pack's own `hermes`, next to its code; None when the code does not run from a pack."""
    found = Path(repo).parent / "bin"
    return found if (found / "hermes").is_file() else None


# ---------- attempts that were cut off ----------

def _interruptions(conn: sqlite3.Connection, task_id: str) -> int:
    """Free cut-offs since the task last got a fresh start."""
    since = conn.execute(
        "SELECT COALESCE(MAX(id), 0) FROM task_events WHERE task_id = ? "
        "AND kind IN ('unblocked', 'gave_up', 'completed', 'assigned')", (task_id,)).fetchone()[0]
    n = 0
    for row in conn.execute("SELECT payload FROM task_events WHERE task_id = ? AND kind = 'reclaimed' AND id > ?",
                            (task_id, since)):
        try:
            payload = json.loads(row[0] or "{}")
        except ValueError:
            continue
        n += isinstance(payload, dict) and payload.get("interrupted") is True
    return n


def mark_interrupted(conn: sqlite3.Connection, row: Any, dead: Any) -> None:
    """Books a dead worker (kanban_db_dispatch._DeadWorker) as cut off when something outside the task ended it."""
    if dead.rate_limited or dead.terminal_provider or dead.protocol_violation:
        return
    stopped = (dead.kind == "nonzero_exit" and dead.code is not None and dead.code - 128 in STOP_SIGNALS
               or dead.kind == "signaled" and dead.code in STOP_SIGNALS)
    # It left no word of its own, the engine saw nothing go wrong, and the dispatcher that started it is gone as well: the
    # engine went down with it.
    lost = dead.kind == "unknown" and not dead.event_payload.get("worker_lost") and _claimer_gone(row["claim_lock"])
    if not (stopped or lost) or _interruptions(conn, row["id"]) >= INTERRUPTED_LIMIT:
        return
    dead.interrupted = True
    dead.event_kind = "reclaimed"
    dead.event_payload["interrupted"] = True
    dead.error_text = f"interrupted, starts again: {dead.error_text}"


def _claim_over(conn: sqlite3.Connection, row: sqlite3.Row, now: int) -> bool:
    """Nothing can be at work under this claim any more, and no other path of the dispatcher would find that out soon."""
    from hermes_cli import kanban_owner_recovery as owner
    from hermes_cli.kanban_db_dispatch import _worker_alive

    kb, lock = _kb(), str(row["claim_lock"])
    if lock.startswith(kb._host_prefix()):
        # Claimed by a dispatcher that went down before it started the worker.
        return (lock.endswith(DISPATCH_MARK) and row["worker_pid"] is None and _claimer_gone(lock)
                and now - (kb._to_epoch(row["run_started_at"]) or now) >= SPAWN_GRACE_SECONDS
                and not owner.owner_reclaim_blocked(conn, row["id"]))
    expires = kb._to_epoch(row["claim_expires"])
    beat = kb._to_epoch(row["last_heartbeat_at"])
    if expires is not None and now - max(expires, beat or 0) >= FOREIGN_CLAIM_SECONDS:
        return True
    if lock.startswith(HOST_PREFIX):
        return False  # another computer's
    # From before the claims had this computer's id: its processes can be looked up here.
    pids = owner._run_worker_pids(conn, row, row["id"])
    receipt = owner._owner_receipt(conn, row["id"])
    return (bool(pids) and _claimer_gone(lock) and not any(_worker_alive(pid, born) for pid, born in pids)
            and (receipt is None or owner._owner_process_gone(receipt)))


def release_abandoned(conn: sqlite3.Connection) -> list[str]:
    """Puts back the running tasks whose claim is over, without counting a failure. Runs first in every tick."""
    kb, now, released = _kb(), int(time.time()), []
    end_lost_turns(conn)
    rows = conn.execute(
        "SELECT t.id, t.claim_lock, t.claim_expires, t.worker_pid, t.worker_started_at, t.last_heartbeat_at, "
        "r.started_at AS run_started_at FROM tasks t LEFT JOIN task_runs r ON r.id = t.current_run_id "
        f"WHERE t.status = 'running' AND t.claim_lock IS NOT NULL AND t.claim_lock NOT LIKE '{TURN_MARK}%'").fetchall()
    for row in rows:
        try:
            if not _claim_over(conn, row, now) or _interruptions(conn, row["id"]) >= INTERRUPTED_LIMIT:
                continue
            with kb.write_txn(conn):
                status = kb._retry_status_for_run(conn, row["id"])
                done = conn.execute(
                    "UPDATE tasks SET status = ?, claim_lock = NULL, claim_expires = NULL, worker_pid = NULL, "
                    "worker_started_at = NULL WHERE id = ? AND status = 'running' AND claim_lock IS ? "
                    "AND worker_pid IS ? AND claim_expires IS ? AND last_heartbeat_at IS ?",
                    (status, row["id"], row["claim_lock"], row["worker_pid"], row["claim_expires"],
                     row["last_heartbeat_at"]))
                if done.rowcount != 1:
                    continue
                payload = {"interrupted": True, "stale_lock": row["claim_lock"], "worker_pid": row["worker_pid"],
                           "retry_status": status}
                run_id = kb._end_run(conn, row["id"], outcome="reclaimed", status="reclaimed",
                                     error="interrupted, starts again: the engine that claimed it is gone",
                                     metadata=dict(payload))
                kb._append_event(conn, row["id"], "reclaimed", payload, run_id=run_id)
            released.append(row["id"])
        except Exception:  # one odd card must not stop the board
            log.exception("kanban: could not check the claim of %s", row["id"])
    return released


# ---------- who does it ----------

def _bots() -> list[str]:
    from hermes_cli.profiles import list_profile_names
    return [n for n in list_profile_names() if not n.startswith("share-")]


def _match(name: str, bots: Iterable[str]) -> list[str]:
    return [b for b in bots if b.startswith(f"{name}-")]


def resolve_assignee(name: Optional[str]) -> Optional[str]:
    """The bot that `name` means: its own name, or the only one that starts with it (`neo` for `neo-nisso`). ValueError
    when there is none: the task would wait for ever."""
    from hermes_cli.profiles import profile_exists

    if not name or profile_exists(name):
        return name
    bots = _bots()
    if len(bots) <= 1:
        return name  # no bots on this engine, so nothing to compare with
    found = _match(name, bots)
    if len(found) == 1:
        return found[0]
    raise ValueError(f"no bot is named '{name}'. " + (f"Did you mean one of: {', '.join(found)}?" if found
                                                      else f"The bots: {', '.join(sorted(bots))}"))


def spawnable_assignee(conn: sqlite3.Connection, task_id: str, assignee: str, *, lane: str, dry_run: bool) -> Optional[str]:
    """The dispatcher's look at a task whose bot may not exist. A short name is put right on the card; with no such bot
    the card is blocked with the reason, so whoever made it hears of it. None: leave the card for this tick."""
    try:
        from hermes_cli.profiles import profile_exists
    except ImportError:
        return assignee  # upstream has its own rule for this

    if dry_run or lane != "ready" or profile_exists(assignee) or len(_bots()) <= 1:
        return assignee
    kb = _kb()
    try:
        found = resolve_assignee(assignee)
    except ValueError as e:
        seen = conn.execute(
            "SELECT MIN(created_at) FROM task_events WHERE task_id = ? AND kind = 'skipped_nonspawnable' AND id > "
            "(SELECT COALESCE(MAX(id), 0) FROM task_events WHERE task_id = ? AND kind = 'assigned')",
            (task_id, task_id)).fetchone()[0]
        if seen is None or time.time() - (kb._to_epoch(seen) or 0) < MISSING_BOT_SECONDS:
            return assignee  # upstream notes it on the card, which starts the wait
        kb.block_task(conn, task_id, reason=f"It cannot start: {e}", kind="needs_input")
        return None
    return found if found and kb.assign_task(conn, task_id, found) else None


# ---------- a worker's question ----------

def _switch(name: str) -> Optional[bool]:
    """What the app wrote; None when there is no such file, or not one of ours."""
    try:
        from hermes_constants import get_default_hermes_root

        data = json.loads((get_default_hermes_root() / name).read_text(encoding="utf-8"))
        enabled = data.get("enabled") if isinstance(data, dict) and data.get("v") == 1 else None
        return enabled if isinstance(enabled, bool) else None
    except Exception:
        return None


def questions_on() -> bool:
    return _switch(QUESTIONS_FILE) is True


def has_giver(conn: sqlite3.Connection, task_id: str) -> bool:
    """A conversation of the app gave the task and hears of it."""
    return conn.execute("SELECT 1 FROM kanban_notify_subs WHERE task_id = ? AND platform = 'tui' LIMIT 1",
                        (task_id,)).fetchone() is not None


def is_question(conn: sqlite3.Connection, task_id: str, *, reason: Optional[str], kind: Optional[str],
                expected_run_id: Optional[int]) -> bool:
    """The worker's own block that the giver may be able to answer. `kind` is the one it asked for: a `dependency` that
    the engine turned into `needs_input` is no question."""
    try:
        return (expected_run_id is not None and kind in (None, "needs_input") and not SIGNAL.search(reason or "")
                and questions_on() and has_giver(conn, task_id))
    except Exception:  # never fail the block
        log.exception("kanban: could not tell whether %s asks a question", task_id)
        return False


def _payload(text: Optional[str]) -> dict:
    try:
        data = json.loads(text or "{}")
    except ValueError:
        return {}
    return data if isinstance(data, dict) else {}


def _marked(payload: Optional[str]) -> bool:
    return _payload(payload).get("nisso_question") is True


def _asked(conn: sqlite3.Connection, task_id: str) -> int:
    return sum(_marked(row[0]) for row in conn.execute(
        "SELECT payload FROM task_events WHERE task_id = ? AND kind = 'blocked'", (task_id,)))


def _last_event(conn: sqlite3.Connection, task_id: str, *kinds: str) -> int:
    return conn.execute(f"SELECT COALESCE(MAX(id), 0) FROM task_events WHERE task_id = ? "
                        f"AND kind IN ({','.join('?' * len(kinds))})", (task_id, *kinds)).fetchone()[0]


def _last_block(conn: sqlite3.Connection, task_id: str) -> tuple[int, dict]:
    """The event that the task was blocked with. A kind that a block got later, by hand, is no block of its own."""
    for row in conn.execute("SELECT id, payload FROM task_events WHERE task_id = ? AND kind = 'blocked' ORDER BY id DESC",
                            (task_id,)):
        payload = _payload(row[1])
        if payload.get("classified_in_place") is not True:
            return row[0], payload
    return 0, {}


def _status(conn: sqlite3.Connection, task_id: str) -> Optional[str]:
    row = conn.execute("SELECT status FROM tasks WHERE id = ?", (task_id,)).fetchone()
    return row and row[0]


def _answered(conn: sqlite3.Connection, task_id: str) -> bool:
    """Somebody, whoever it was, wrote a comment between the last block and the first unblock after it. The command line
    writes its `BLOCKED: …` comment before the block, so that one is outside."""
    block, _ = _last_block(conn, task_id)
    return block > 0 and conn.execute(
        "SELECT 1 FROM task_events WHERE task_id = ? AND kind = 'commented' AND id > ? AND id < "
        "(SELECT MIN(id) FROM task_events WHERE task_id = ? AND kind = 'unblocked' AND id > ?) LIMIT 1",
        (task_id, block, task_id, block)).fetchone() is not None


def block_history(conn: sqlite3.Connection, task_id: str, kind: Optional[str], prev_kind: Optional[str],
                  prev_recurrences: int, question: bool) -> tuple[Optional[str], int]:
    """The `prev_kind` and `prev_recurrences` that the engine routes this block by. An answered question is no loop, so
    the count starts again; the one over the limit goes to triage."""
    if question:
        try:
            if _asked(conn, task_id) >= QUESTION_LIMIT:
                return kind, _kb().BLOCK_RECURRENCE_LIMIT - 1
            if _answered(conn, task_id):
                return (None if kind else ""), 0  # a kind that differs from this one
        except Exception:  # never fail the block
            log.exception("kanban: could not read the earlier questions of %s", task_id)
    return prev_kind, prev_recurrences


def untagged(text: str) -> str:
    """An invisible character takes the meaning of the tag from one that a bot wrote (app/src/shared/question-note.ts)."""
    return re.sub(r"<(?=/?nisso-question)", "<\u2060", text, flags=re.IGNORECASE)


def question_text(task_id: str, title: str, who: str, reason: str, board: str) -> str:
    """What the conversation that gave the task is told. The sample comment is run in a shell: no single quote in it.
    By the tag and the words the app shows it as a line of its own, not as the owner's message (question-note.ts there)."""
    who, title = (untagged(" ".join(text.split())) for text in (who, title))
    question = untagged(reason[:QUESTION_CHARS])
    return f"""<nisso-question>
⏸ @{who} has a question about the task you gave it, and waits for your answer.
Task {task_id} on board {board}: {title}
Question: {question}

You gave this task, so answer it yourself if you can: from this conversation, the project or your memory, or by a decision that is easy to undo. Do not invent facts.
Always pass it on to the owner if it costs money, sends or publishes something, deletes something or is hard to undo, or differs from what the owner asked for: call ask_owner with task_id "{task_id}" and board "{board}", then go on with other work. Their answer reaches the task by itself.
To answer it yourself, run both commands:
hermes kanban --board {board} comment {task_id} '<your answer, and that it is your decision and not that of the owner>'
hermes kanban --board {board} unblock {task_id}
The text cannot contain a single quote. In your final report to the owner, list what you settled under "Decided without you".
</nisso-question>"""


# What ends a block. `kanban promote` writes no `unblocked`, and the block of a task that keeps failing is no `blocked`
# event: the `claimed` of the attempt between them tells such a block from the question before it.
BLOCK_ENDS = ("unblocked", "claimed")


def open_question(conn: sqlite3.Connection, task_id: str) -> bool:
    """The task is blocked, and by a marked question."""
    block, payload = _last_block(conn, task_id)
    return (payload.get("nisso_question") is True and _status(conn, task_id) == "blocked"
            and block > _last_event(conn, task_id, *BLOCK_ENDS))


def with_owner(conn: sqlite3.Connection, task_id: str) -> bool:
    """The question was passed on to the owner, and nothing has moved the task since."""
    return (_status(conn, task_id) in ("blocked", "scheduled") and _last_event(conn, task_id, "nisso_with_owner")
            > max(_last_block(conn, task_id)[0], _last_event(conn, task_id, *BLOCK_ENDS)))


def give_to_owner(conn: sqlite3.Connection, task_id: str) -> bool:
    """Passes an open question on to the owner. Whether the owner has it now."""
    kb = _kb()
    with kb.write_txn(conn):
        if not open_question(conn, task_id):
            return False
        if not with_owner(conn, task_id):
            kb._append_event(conn, task_id, "nisso_with_owner")
    return True


# What takes a task out of triage, or puts it back there by hand.
TRIAGE_ENDS = ("status", "specified", "decomposed", *BLOCK_ENDS)


def waits_in_triage(conn: sqlite3.Connection, task_id: str) -> bool:
    """The task came to triage with a marked question, and has not left since."""
    row = conn.execute("SELECT id, kind, payload FROM task_events WHERE task_id = ? AND kind IN ('blocked', 'block_loop_detected') "
                       "ORDER BY id DESC LIMIT 1", (task_id,)).fetchone()
    return (row is not None and row["kind"] == "block_loop_detected"
            and json.loads(row["payload"] or "{}").get("nisso_question") is True
            and row["id"] > _last_event(conn, task_id, *TRIAGE_ENDS))


def without_questions(task_ids: list[str]) -> list[str]:
    """The tasks in triage of the current board that the gateway may rewrite or split by itself. One that cannot be told
    stays where it is: going on with it would lose the owner's question."""
    free = []
    try:
        from hermes_cli import kanban_db_connect as kbc

        with kbc.connect_closing() as conn:
            for task_id in task_ids:
                try:
                    if not waits_in_triage(conn, task_id):
                        free.append(task_id)
                except Exception:
                    log.exception("kanban: could not tell whether %s waits for the owner in triage", task_id)
    except Exception:  # the engine would note it at debug level only
        log.warning("kanban: the tasks in triage are left alone, their questions could not be read", exc_info=True)
        return []
    return free


def held_by_owner(conn: sqlite3.Connection, task_id: str, board: Optional[str] = None) -> str:
    """Why a bot may not unblock this task; empty when it may. The app's own way (PATCH) does not ask."""
    if not with_owner(conn, task_id):
        return ""
    return ("The owner has this question now, so only their answer moves the task. If they decided it in this conversation, "
            f"call record_owner_answer with task_id {task_id}, board {board or _kb().get_current_board()} and their decision")


def question_state(conn: sqlite3.Connection, task_id: str) -> dict:
    """What the app asks about a task. `conversation`: the one that gave it, under the id it goes on with today."""
    from tools.kanban_tools import _live_tui_session_key

    sub = conn.execute("SELECT chat_id, notifier_profile FROM kanban_notify_subs WHERE task_id = ? AND platform = 'tui' "
                       "ORDER BY created_at, rowid LIMIT 1", (task_id,)).fetchone()
    profile = sub and (sub["notifier_profile"] or "default")
    return {"giver": sub is not None and questions_on(), "open": open_question(conn, task_id),
            "with_owner": with_owner(conn, task_id),
            "conversation": sub and {"session_id": _live_tui_session_key(sub["chat_id"], profile), "profile": profile}}


def call_meta(server_name: str, tool_name: str) -> Optional[dict]:
    """What the app is told with a question to the owner: the conversation that asks, under the id it goes on with today.
    No other server ever learns it, and no other call pays for looking it up. A worker and a scheduled run have none."""
    if server_name != APP_SERVER or not tool_name.startswith(ASK_TOOLS) or os.environ.get("HERMES_KANBAN_TASK"):
        return None
    try:
        from tools.kanban_tools import _resolve_notify_target

        target = _resolve_notify_target()
        if target is None or target["platform"] != "tui":
            return None
        return {"nisso/session": target["chat_id"], "nisso/profile": target["notifier_profile"]}
    except Exception:  # never fail the call
        log.exception("could not tell which conversation asks the owner")
        return None


# ---------- the kanban switch ----------

REFUSED = ("The owner turned off the kanban in the app's settings, so no new task can be made. Do the work in this "
           "conversation, or tell the owner that it needs the kanban.")


def kanban_switch() -> Optional[bool]:
    """On, off, or None when the app has not said: then nothing is refused and no card is made by itself."""
    return _switch(KANBAN_FILE)


def _in_a_bot() -> bool:
    return bool(os.environ.get("HERMES_SESSION_ID") or os.environ.get("HERMES_KANBAN_TASK"))


def refused(action: str) -> str:
    """Why this kanban command may not run in a bot's terminal; empty when it may."""
    return REFUSED if action in ("create", "swarm") and _in_a_bot() and kanban_switch() is False else ""


def terminal_board(action: str) -> Optional[str]:
    """The board of the conversation's project, for a new task in a bot's terminal that names no board. A worker stays on
    its own."""
    if action != "create" or any(os.environ.get(k) for k in ("HERMES_KANBAN_TASK", "HERMES_KANBAN_BOARD", "HERMES_KANBAN_DB")):
        return None
    session = os.environ.get("HERMES_SESSION_ID")
    try:
        from plugins.nisso_projects.context import project_board

        return project_board(session) if session else None
    except Exception:  # the board in use, as upstream
        return None


# ---------- the cards of a conversation's work ----------

@functools.lru_cache(maxsize=1)
def _turn_claim_of(pid: int) -> str:
    from hermes_cli.kanban_db_dispatch import _process_fingerprint

    return f"{TURN_MARK}{host_id()}:{pid}:{_process_fingerprint(pid) or ''}"


def is_turn_card(conn: sqlite3.Connection, task_id: str) -> bool:
    """A conversation works on it now, so no worker may."""
    row = conn.execute("SELECT claim_lock FROM tasks WHERE id = ? AND status = 'running'", (task_id,)).fetchone()
    return row is not None and str(row[0] or "").startswith(TURN_MARK)


def turn_cards(conn: sqlite3.Connection, sessions: Iterable[str]) -> list[dict]:
    """The cards of these conversations, oldest first. The archived ones too: their work makes no second card."""
    ids = list(sessions)
    return [dict(r) for r in conn.execute(
        f"SELECT id, title, status FROM tasks WHERE session_id IN ({','.join('?' * len(ids))}) "
        f"AND idempotency_key LIKE '{TURN_KEY}%' ORDER BY created_at, rowid", ids)]


def _end_turn(conn: sqlite3.Connection, task_id: str, outcome: str, summary: Optional[str]) -> None:
    kb = _kb()
    conn.execute("UPDATE tasks SET status = 'done', result = ?, completed_at = ?, claim_lock = NULL, claim_expires = NULL, "
                 "last_heartbeat_at = NULL WHERE id = ?", (summary, int(time.time()), task_id))
    run = kb._end_run(conn, task_id, outcome=outcome, summary=summary)
    kb._append_event(conn, task_id, "nisso_turn", {"outcome": outcome}, run_id=run)


def open_turn_cards(conn: sqlite3.Connection, *, bot: str, session: str, again: Iterable[str], new: Iterable[str],
                    request: str) -> dict[str, int]:
    """Says that the conversation works on these: `again` are cards of it, `new` the titles of new ones. Returns each
    card with its run. Never `ready` for anybody else to see, so no dispatcher takes one."""
    import secrets

    kb, now, out = _kb(), int(time.time()), {}
    with kb.write_txn(conn):
        for task_id in dict.fromkeys(again):
            if is_turn_card(conn, task_id):  # its turn never said that it ended
                _end_turn(conn, task_id, "interrupted", None)
            row = conn.execute("SELECT status FROM tasks WHERE id = ?", (task_id,)).fetchone()
            if row is not None and row[0] == "done":
                out[task_id] = 0
        for title in new:
            out[kb.create_task(conn, title=title, body=request or None, assignee=bot, created_by=bot, session_id=session,
                               workspace_kind="scratch", idempotency_key=TURN_KEY + secrets.token_hex(8))] = 0
        for task_id in list(out):
            status = conn.execute("SELECT status FROM tasks WHERE id = ?", (task_id,)).fetchone()[0]
            run = kb._claim_and_open_run(conn, task_id, status, _turn_claim_of(os.getpid()), now + TURN_EXPIRES, now)
            if run is None:
                del out[task_id]
                continue
            conn.execute("UPDATE tasks SET completed_at = NULL, result = NULL WHERE id = ?", (task_id,))
            out[task_id] = run
    return out


def close_turn_cards(conn: sqlite3.Connection, cards: dict[str, int], *, outcome: str, summary: Optional[str]) -> None:
    """The turn is over. A card that the owner moved in the meantime, or that another turn has, stays as it is."""
    with _kb().write_txn(conn):
        for task_id, run in cards.items():
            if is_turn_card(conn, task_id) and _kb()._current_run_id(conn, task_id) == run:
                _end_turn(conn, task_id, outcome, summary)


def _turn_over(row: sqlite3.Row, now: int) -> bool:
    from hermes_cli.kanban_db_dispatch import _worker_alive

    _, host, pid, birth = (str(row["claim_lock"]).split(":", 3) + ["", "", ""])[:4]
    if host != host_id():
        return now - (_kb()._to_epoch(row["started_at"]) or now) >= FOREIGN_TURN_SECONDS
    return not pid.isdigit() or not _worker_alive(int(pid), birth or None)


def end_lost_turns(conn: sqlite3.Connection) -> list[str]:
    """Ends the cards whose process went away in the middle of the work."""
    now, ended = int(time.time()), []
    try:
        for row in conn.execute(
                "SELECT t.id, t.claim_lock, t.current_run_id, r.started_at FROM tasks t LEFT JOIN task_runs r "
                f"ON r.id = t.current_run_id WHERE t.status = 'running' AND t.claim_lock LIKE '{TURN_MARK}%'").fetchall():
            if _turn_over(row, now):
                close_turn_cards(conn, {row["id"]: row["current_run_id"]}, outcome="interrupted", summary=None)
                ended.append(row["id"])
    except Exception:  # must not stop the board
        log.exception("kanban: could not check the cards of the conversations")
    return ended


# ---------- reporting back ----------

def report_back(conn: sqlite3.Connection, task_ids: Iterable[str]) -> bool:
    """Ties tasks made with the command line to the conversation whose bot ran it, as the kanban_create tool does.
    A worker's tasks inherit that from its own task, and a scheduled job's conversation is never gone on with."""
    from gateway.session_context import get_session_env

    if os.environ.get("HERMES_KANBAN_TASK") or get_session_env("HERMES_CRON_SESSION", ""):
        return False
    try:
        from tools.kanban_tools import _maybe_auto_subscribe, _persisted_session_id

        ids = [t for t in task_ids if t]
        session = _persisted_session_id(get_session_env("HERMES_SESSION_ID", ""))
        if session:
            with _kb().write_txn(conn):
                conn.executemany("UPDATE tasks SET session_id = COALESCE(session_id, ?) WHERE id = ?",
                                 [(session, t) for t in ids])
        return bool(ids) and all([_maybe_auto_subscribe(conn, t) for t in ids])
    except Exception:  # the task exists: never fail its creation
        log.exception("kanban: could not tie the new tasks to their conversation")
        return False


def waiting_reports() -> list[dict]:
    """Conversations with a report that nobody has picked up: `[{session_id, profile, event_id, board}]`. Only an open
    conversation looks for its reports, so the app opens these again. A subscription whose conversation went on under a
    new id (compaction) is moved there first."""
    from contextlib import closing

    from hermes_cli import kanban_db_connect as kbc
    from hermes_cli import kanban_db_notify as kbn
    from tools.kanban_tools import _live_tui_session_key

    marks = ",".join("?" * len(REPORT_KINDS))
    out: dict[tuple, dict] = {}
    for board in _kb().list_boards(include_archived=False):
        slug = board["slug"]
        try:
            with closing(kbc.connect(board=slug)) as conn:
                rows = conn.execute(
                    "SELECT s.chat_id, s.notifier_profile, MAX(e.id) AS event_id FROM kanban_notify_subs s "
                    "JOIN task_events e ON e.task_id = s.task_id AND e.id > s.last_event_id "
                    f"WHERE s.platform = 'tui' AND e.kind IN ({marks}) AND e.created_at <= ? "
                    "GROUP BY s.chat_id, s.notifier_profile",
                    (*REPORT_KINDS, int(time.time()) - REPORT_GRACE_SECONDS)).fetchall()
                for row in rows:
                    profile = row["notifier_profile"] or "default"
                    session = _live_tui_session_key(row["chat_id"], profile)
                    if session != row["chat_id"]:
                        kbn.retarget_notify_subs(conn, platform="tui", from_chat_ids=(row["chat_id"],), to_chat_id=session)
                    out[(slug, session)] = {"session_id": session, "profile": profile, "board": slug,
                                            "event_id": int(row["event_id"])}
        except Exception:
            log.exception("kanban: could not read the waiting reports of board %s", slug)
    return list(out.values())
