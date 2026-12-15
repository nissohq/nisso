"""Does the plugin work on this Python? Run as `python -I selftest.py`; prints one JSON line:
{"ok": bool, "failed": [check, ...]} and exits 0 only when ok. Needs nothing of the engine, and only a temporary folder.
"""

from __future__ import annotations

import json
import os
import sqlite3
import sys
import tempfile
from pathlib import Path

# Run as a script, this file's folder is the plugin; the package is one up.
if __package__ in (None, ""):
    sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from nisso_projects import context  # noqa: E402


def run_selftest(home: Path) -> list[str]:
    """The checks that failed."""
    (home / context.INDEX_FILE).write_text(json.dumps({
        "v": context.VERSION, "enabled": True,
        "projects": {"p_1": {"name": "Webshop", "description": "Sells bread.", "folder": None, "board": "default", "rev": "r1"}},
        "sessions": {"default/s1": "p_1"}, "jobs": {}, "tasks": {}, "boards": {},
    }), encoding="utf-8")
    db = sqlite3.connect(home / "state.db")
    db.executescript("CREATE TABLE sessions (id TEXT, parent_session_id TEXT); INSERT INTO sessions VALUES ('s2', 's1');"
                     "CREATE TABLE session_admissions (seq INTEGER, request_id TEXT, principal_id TEXT, target_session_id TEXT);")
    db.close()
    block = (context.project_context(session_id="s1") or {}).get("context", "")
    stamp = context.stamp_tool(f"{context.TOOL_PREFIX}list_projects", {}, session_id="s1")
    context.note_job("cronjob_manage", {"action": "create"}, '{"success": true, "job_id": "j1"}', session_id="s1")
    events = home / context.EVENTS_FILE
    checks = {
        "context": "Sells bread." in block,
        "parent": context.project_context(session_id="s2") == {"context": block},
        "once": context.project_context(session_id="s1", conversation_history=[{"role": "user", "content": "x", "api_content": block}]) is None,
        "cancel": 'id=""' in (context.project_context(session_id="s3", conversation_history=[{"role": "user", "content": block}]) or {}).get("context", ""),
        "none": context.project_context(session_id="s3") is None,
        "stamp": stamp == {"action": "modify", "args": {context.SESSION_ARG: "s1", context.PROJECT_ARG: "p_1"}},
        "board": context.stamp_tool("kanban_create", {}, session_id="s1") == {"action": "modify", "args": {"board": "default"}},
        "job": events.is_file() and '"job": "j1"' in events.read_text(encoding="utf-8"),
    }
    return [name for name, ok in checks.items() if not ok]


def main() -> int:
    for key in ("HERMES_KANBAN_TASK", "HERMES_KANBAN_BOARD"):
        os.environ.pop(key, None)
    try:
        with tempfile.TemporaryDirectory(prefix="nisso-projects-selftest-") as d:
            os.environ["HERMES_HOME"] = d
            failed = run_selftest(Path(d))
    except Exception as e:  # noqa: BLE001
        print(f"selftest: {type(e).__name__}: {e}", file=sys.stderr)
        failed = ["crash"]
    print(json.dumps({"ok": not failed, "failed": failed}), flush=True)
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
