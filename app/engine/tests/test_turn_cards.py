"""nisso_projects/cards.py without the engine: what work is, and which tasks a message is about. The cards themselves are in
engine-tests/test_turn_cards.py."""

from __future__ import annotations

import json
import sqlite3

import pytest

from nisso_projects import cards

CARDS = [{"id": "t_a", "title": "Fix the login", "status": "done"}, {"id": "t_b", "title": "Write the letter", "status": "done"}]


@pytest.mark.parametrize("tool, args, work", [
    ("terminal", {"command": "ls"}, True), ("write_file", {}, True), ("delegate_task", {}, True), ("web_search", None, True),
    ("mcp__nisso_goals__doc_write", {}, True),
    ("memory", {}, False), ("hindsight_recall", {}, False), ("session_search", {}, False), ("skill_view", {}, False),
    ("clarify", {}, False), ("todo", {}, False), ("mcp__nisso_goals__ask_owner", {}, False), ("kanban_create", {}, False),
    ("terminal", {"command": "hermes kanban --board x show t_1"}, False),
    ("terminal", {"command": "hermes kanban list && rm x"}, True),
    ("tool_call", {"name": "kanban_show", "arguments": {}}, False), ("tool_call", {"name": "image_generate"}, True),
])
def test_what_counts_as_work(tool, args, work):
    assert cards._is_work(tool, args) is work


@pytest.mark.parametrize("reply, means", [
    ('{"continue": [2], "new": []}', (["t_b"], [])),
    ('```json\n{"continue": [], "new": ["Book the flight.", "Book the flight"]}\n```', ([], ["Book the flight"])),
    ('{"continue": [1], "new": ["Book  the flight"]}', (["t_a"], ["Book the flight"])),
    ('{"continue": [9, 0, true, "1"], "new": [3, ""]}', None),
    ('{"continue": [], "new": []}', None), ("Sure, I will!", None), ("[]", None), (None, None),
])
def test_the_model_s_answer(reply, means):
    assert cards._read(reply, CARDS) == means


def test_a_model_cannot_flood_the_board():
    again, new = cards._read(json.dumps({"new": [f"Task {n} " + "x" * 200 for n in range(50)]}), [])
    assert len(new) == cards.MAX_NEW and all(len(t) <= cards.TITLE_CHARS for t in new)


@pytest.mark.parametrize("message, known, last, means", [
    ("rendben", CARDS, ["t_a"], (["t_a"], [])),
    ("rendben", CARDS, [], (["t_b"], [])),  # after a restart: the newest
    ("rendben", [], [], ([], ["rendben"])),
    ("# Please write a new page for the bakery\nwith photos", CARDS, ["t_a"], ([], ["Please write a new page for the bakery"])),
    ("", [], [], ([], ["…"])),
])
def test_without_the_model_a_rule_decides(monkeypatch, message, known, last, means):
    def none(_messages):
        raise RuntimeError("no model")
    monkeypatch.setattr(cards, "_ask", none)
    assert cards.choose(message, "", known, last) == means


def test_what_the_model_is_asked(monkeypatch):
    seen = []
    monkeypatch.setattr(cards, "_ask", lambda m: seen.append(m) or '{"continue": [1]}')
    assert cards.choose("yes, do it", "Shall I fix the login?", CARDS, []) == (["t_a"], [])
    text = seen[0][1]["content"]
    assert "1. Fix the login\n2. Write the letter" in text and "Shall I fix the login?" in text and "yes, do it" in text


def test_the_app_s_notes_are_no_part_of_a_message():
    assert cards._text('<nisso-project id="p" rev="r">\nx\n</nisso-project>\n\nhello') == "hello"
    # The note of shared/media.ts: it would make a short message a long one.
    assert cards._text("yes\n\n[This app: this chat shows images, videos and audio files. Send a local file like this: MEDIA:/absolute/path "
                       "(one per line); do not say that you cannot attach it.]") == "yes"
    assert cards._text([{"type": "text", "text": "hello"}, {"type": "image"}]) == "hello"


def test_a_conversation_keeps_its_ids_through_compressions_but_not_through_a_branch(tmp_path):
    with sqlite3.connect(tmp_path / "state.db") as c:
        c.execute("CREATE TABLE sessions (id TEXT, parent_session_id TEXT, source TEXT, end_reason TEXT)")
        c.executemany("INSERT INTO sessions VALUES (?, ?, ?, ?)", [
            ("root", None, "desktop", "compression"), ("mid", "root", "desktop", "compression"), ("tip", "mid", "desktop", None),
            ("other", None, "desktop", "tui_close"), ("branch", "other", "desktop", None), ("job", None, "cron", None)])
    c.close()
    assert cards._conversation(tmp_path, "tip") == (["tip", "mid", "root"], "desktop")
    assert cards._conversation(tmp_path, "branch") == (["branch"], "desktop")
    assert cards._conversation(tmp_path, "job") == (["job"], "cron")
    assert cards._conversation(tmp_path / "none", "x") == (["x"], "")


def test_the_hooks_say_nothing_without_the_engine():
    cards.turn_started(session_id="s", turn_id="t", user_message="x")
    assert cards.tool_used(tool_name="terminal", args={}, session_id="s", turn_id="t") is None
    assert cards.tool_used(tool_name="kanban_create", args={}, session_id="s", turn_id="t") is None
    cards.turn_answered(turn_id="t", assistant_response="x")
    cards.turn_ended(session_id="s", turn_id="t")
