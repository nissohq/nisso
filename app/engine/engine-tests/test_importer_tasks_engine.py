"""The import helper's `tasks` between two homes of the real, pinned engine. Run by scripts/sharing/engine-tests.sh."""

from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

if os.environ.get("NISSO_ENGINE_TESTS") != "1":
    pytest.exit("run these with scripts/sharing/engine-tests.sh: they must not see the real ~/.hermes", 2)

from hermes_cli import kanban_db as kb
from hermes_cli import kanban_db_connect as kbc

HELPER = Path(__file__).resolve().parents[1] / "importer" / "nisso_import.py"


def test_open_tasks_come_paused_and_go_on_when_the_user_says_so(tmp_path, monkeypatch):
    old, new = tmp_path / "old", tmp_path / "new"
    ids = {}
    monkeypatch.setenv("HERMES_HOME", str(tmp_path / "engine"))  # without the bots of other tests: a task is for one that exists
    monkeypatch.setenv("HERMES_KANBAN_HOME", str(old))
    kb.create_board("shop", name="The shop")
    for board in ("default", "shop"):
        with kbc.connect_closing(board=board) as c:
            first = kb.create_task(c, title="First", assignee="dev")
            second = kb.create_task(c, title="Second", assignee="dev", parents=[first])
            stuck = kb.create_task(c, title="Stuck", assignee="dev", initial_status="blocked")
            finished = kb.create_task(c, title="Finished", assignee="dev")
            assert kb.complete_task(c, finished, result="Well done")
            ids[board] = (first, second, stuck, finished)

    monkeypatch.setenv("HERMES_KANBAN_HOME", str(new))
    with kbc.connect_closing(board="default") as c:
        own = kb.create_task(c, title="Already here", assignee="dev-nisso")

    def run() -> dict:
        args = ["tasks", "--kind", "hermes", "--source", old, "--home", new, "--work", tmp_path / "work",
                "--bots", '{"default": "default", "dev": "dev-nisso"}']
        p = subprocess.run([sys.executable, "-B", HELPER, *args], capture_output=True, text=True)
        assert p.returncode == 0, p.stdout + p.stderr
        return json.loads(p.stdout)

    r = run()
    assert (r["tasks"], r["paused"], r["unassigned"], r["existing"]) == (8, 4, 0, 0)
    assert run()["existing"] == 8
    assert [(b["slug"], b["name"]) for b in kb.list_boards()][1:] == [("shop", "The shop")]
    for board, (first, second, stuck, finished) in ids.items():
        with kbc.connect_closing(board=board) as c:
            def status(t: str) -> str:
                return kb.get_task(c, t).status

            assert kb.recompute_ready(c) == 0
            assert [status(t) for t in (first, second, stuck, finished)] == ["scheduled", "scheduled", "blocked", "done"]
            assert kb.get_task(c, finished).result == "Well done" and kb.get_task(c, first).assignee == "dev-nisso"
            assert kb.unblock_task(c, second) and kb.unblock_task(c, first) and kb.unblock_task(c, stuck)
            assert [status(t) for t in (first, second, stuck)] == ["ready", "todo", "ready"]
            assert kb.complete_task(c, first, result="All of it is done")
            kb.recompute_ready(c)
            assert status(second) == "ready"
    with kbc.connect_closing(board="default") as c:
        assert kb.get_task(c, own).status == "ready"
