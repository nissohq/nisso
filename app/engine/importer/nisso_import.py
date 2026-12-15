"""Lists an older assistant on this Mac and turns a chosen agent of it into a stage folder. The source is only read.

Run by the app on the core pack's Python:

    <core>/hermes/venv/bin/python3 -I -B <dir>/nisso_import.py COMMAND ...

That interpreter's venv brings the engine's modules through its hermes-agent.pth (also under `-I`), so no path to
them is passed: hermes_state, and hermes_yaml to read YAML.
The scripts' own folder is added here, because `-I` leaves it out. `-B`: nothing may be written next to the scripts.

Every command also takes `--parent PID`: the helper ends by itself once that process, which started it, is gone.

    scan     --kind K --source DIR --work DIR
             {"ok": true, "agents": [{id, main, name, description, has_soul, skills: [{id, name, bundled}],
              mcp: [{name, needs_keys, uses_source_path}], memories: {files, nisso},
              sessions: {people, automatic, people_90d}, sessions_error: null | "newer_schema" | "unreadable",
              schedules, tasks, telegram, channels: [str], problems}]}
             `name` is the id when the agent has no shown name. `memories.files` counts the entries in both files.
             `people_90d` is what `sessions --since <90 days ago>` writes. `channels`: the other messaging channels
             that are switched on or have their credentials, by name only ("discord"), sorted. `tasks`: those on all boards
             of the install, told with the main agent; 0 with the others, and always for `openclaw`, which has no boards.

    stage    --kind K --source DIR --agent ID --out DIR [--with-keys]
             {"ok": true, "problems": [...], "left_out": [{skill, path}], "not_brought": [str]}.
             DIR is made, or must be empty.
             `left_out`: what did not come along from a skill: a link that leaves it or leads nowhere, a file that
             cannot be read, a pipe.
             With path "SKILL.md" the whole skill was left out, since it is none without that file.
             `not_brought`: what the agent has but Nisso has no place for, by file name or code, to be shown to the user.
             Always empty for `hermes`; the codes of `openclaw` are below. Written to DIR:
               SOUL.md, memories/MEMORY.md, memories/USER.md   byte for byte, when present
               memories/entries.jsonl   {content, file, created_at?} per line
               skills/<id>/             as they are, credential files too, without links that leave the skill; not the
                                        ones shipped with the engine that nobody changed
               config.json              {name, description, toolsets: [..] | null, mcp_servers: {name: server},
                                         missing_keys: {server: ["env.API_KEY", "args.1"]},
                                         secret_places: the same, of all secrets, also with --with-keys}
               cron.json                {jobs: [..], missing_keys: {job id: [..]},
                                         missing_scripts: [{id, name, script}]}
               scripts/<name>           the files that jobs name in `script` or `monitor_script`, when there are any.
                                        In cron.json that is the name in this folder. A script that is not there, or
                                        lies outside the source's scripts folder, is in missing_scripts (id and name
                                        are the job's). What a script itself loads is not looked for
               telegram.json            {env: {TELEGRAM_BOT_TOKEN, ..}, missing_keys: [..]}; env is empty without a bot
               hindsight.json           {api_url?, bank_id, shared_bank_id?, api_key?, missing_keys: [..]}, when present.
                                        `shared_bank_id`: a second bank, that more agents can use
               nisso_memory.db          when present
             Each place in missing_keys is null in the file. Without --with-keys that is every secret; with it, only a
             `${NAME}` that has no value in the agent's `.env`. Model provider keys from the source's own settings are
             never written; a key that an MCP server has in its own settings is that server's, also when it is a
             provider's.

    sessions --kind K --source DIR --agent ID --work DIR --out FILE [--since EPOCH] [--automatic]
             {"ok": true, "sessions": n, "messages": n, "failed": [id]}. One conversation per line, oldest first, a
             parent before its child. --since goes by last activity; earlier parts of such a conversation that ended in
             compression come too. Another parent may be left out: the child still names it and the engine detaches it.
             --automatic adds the runs without a person (AUTOMATIC).

    tasks    --kind hermes --source DIR --home DIR --bots JSON --work DIR
             {"ok": true, "tasks": n, "existing": n, "paused": n, "unassigned": n, "models_cleared": n, "lost_files": n,
              "unreadable": [str], "archived": [str]}. The one command that writes into Nisso's engine: --home is that
             engine's home. Copies the tasks of all boards with their comments, links, history and files onto the boards of
             the same slug; a task whose id is there (`existing`) is left alone, so it can be repeated.
             --bots: {agent id: bot id}. An open task of an agent that is not in it comes without one (`unassigned`).
             `paused`: the open tasks, which come as `scheduled`, so that no bot starts them; blocked ones stay blocked.
             `models_cleared`: open tasks that had a model of their own. `lost_files`: attachments that are gone, or lie
             outside the source. `unreadable`, `archived`: names of boards that did not come: damaged, or put away here.
             Workspaces, logs and who is told of a task stay behind.

    retired  --db FILE --work DIR
             {"ok": true, "ids": [str]}: the conversations deleted in Nisso. Empty when there is no such file.

`problems` names the parts that could not be read, as a whole or a piece of them (one MCP server, one job): config, env,
profile, soul, persona, memories, nisso_memory, skills, cron, tasks, hindsight, workspace. On failure: exit 1 and
{"ok": false, "error": code}, code being usage, bad_path, not_empty, no_source, no_agent, newer_schema, unreadable, engine
or failed. stderr has at most an exception's type and place, never content.

What is different with `--kind openclaw`:
  - The agent's texts are in its workspace, which may lie outside the source. Problem `workspace`: the settings name one
    that is not there, so its texts, memories and skills are missing.
  - SOUL.md is the workspace's SOUL.md, IDENTITY.md and AGENTS.md, in this order and each byte for byte, with one blank line
    ("\\n\\n") between them; a missing or blank one is left out. `has_soul`: any of them has text. Problem `persona`
    (instead of `soul`): one of them is not UTF-8 or cannot be read, so it is missing there.
  - name and description come from the settings, else from the fields Name, and Creature and Vibe, of IDENTITY.md. A
    description of several lines or over 200 characters is left empty.
  - cron.json has {importable: false, names: [str]} and no jobs: they are only listed. Without `importable` (the other
    source) the jobs can be imported.
  - entries.jsonl holds MEMORY.md, USER.md and the notes, cut before each heading; the pieces of a file joined give that
    file. The notes are all .md files in memory/ and its folders; they are also copied, to memories/memory/<path>. `file` is
    then "memory/<path>", and one with a day in its name has created_at, in seconds.
  - skills/<id>: always one folder deep. Shared skills come with the main agent only.
  - telegram: at most one bot per agent, its token and the people allowed by number, in the settings or by pairing (not when
    the settings say that pairing lets no one in; problem `config` when that list cannot be read). `channels` has
    "telegram" when a bot is set up but its token cannot be read (it stands in a password store, or its file is gone).
  - not_brought: the names of the other .md files at the top of the workspace ("TOOLS.md"), without blank ones and
    BOOTSTRAP.md; "memory/<path>": a file there that is no .md, or a link that leaves it (hidden ones are not named);
    "extra_skills" and "personal_skills": there are skills in the folders that the settings add, or in .agents/skills next
    to the source; "mcp_oauth:<server>": that server's own sign-in settings; "mcp_fields:<server>": other settings of it;
    "telegram_second_bot": the agent has more than one bot; "telegram_allowed_by_name": people allowed by name, or
    everyone ("*"), since only numbers come along; "telegram_groups": the settings for groups; "session_store": the
    settings keep conversations in another place, where they are not looked for.
  - sessions: when the database cannot be read, those in files still come, and the answer also has
    "sessions_error": "newer_schema" | "unreadable". Without any in files it fails with that code.
    A conversation's id is openclaw-<agent>-<id there>. Each line also has `_unmapped`: how many pieces (images, hidden
    messages, events of a kind that is not known or whose text is gone) were left out. The caller takes it off before the
    import. There are no parents, and two conversations can have the same title.

A source is a module with `open_source(root) -> object` that has `scan(work)`, `stage(agent, out, with_keys)`,
`sessions(agent, work, out, since, automatic)`, `tasks(work, home, bots)` when it has boards, and `other_folders`, the places outside `root` that it reads.
"""

from __future__ import annotations

import argparse
import contextlib
import importlib
import json
import logging
import os
import signal
import sqlite3
import sys
import tempfile
import threading
import time
import warnings
from collections.abc import Iterator
from pathlib import Path

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from import_shared import (  # noqa: E402
    AUTOMATIC, Refused, copy_database, is_same_file, isolate_engine, query_source, retired_prefix,
)

__all__ = ["AUTOMATIC", "copy_database", "main"]

SOURCES = {"hermes": "engine_source", "openclaw": "openclaw_source"}


class _Parser(argparse.ArgumentParser):
    def error(self, message: str):
        raise Refused("usage")


def _parser() -> argparse.ArgumentParser:
    p = _Parser(add_help=False, allow_abbrev=False)
    commands = p.add_subparsers(dest="command", required=True, parser_class=_Parser)

    def command(name: str, *paths: str) -> argparse.ArgumentParser:
        c = commands.add_parser(name, add_help=False, allow_abbrev=False)
        c.add_argument("--parent", type=int)
        for path in paths:
            c.add_argument(path, type=Path, required=True)
        return c

    def source_command(name: str, *paths: str) -> argparse.ArgumentParser:
        c = command(name, "--source", *paths)
        c.add_argument("--kind", choices=sorted(SOURCES), required=True)
        return c

    source_command("scan", "--work")
    stage = source_command("stage", "--out")
    stage.add_argument("--agent", required=True)
    stage.add_argument("--with-keys", action="store_true")
    sessions = source_command("sessions", "--work", "--out")
    sessions.add_argument("--agent", required=True)
    sessions.add_argument("--since", type=float)
    sessions.add_argument("--automatic", action="store_true")
    source_command("tasks", "--home", "--work").add_argument("--bots", type=json.loads, required=True)
    command("retired", "--db", "--work")
    return p


def _outside(source: Path, *targets: Path) -> None:
    """Nothing is ever written into the source, also not through a link or by a wrong argument."""
    for t in targets:
        real = t.resolve()
        if any(is_same_file(source, p) for p in (real, *real.parents)):
            raise Refused("bad_path")


@contextlib.contextmanager
def _own_folder(work: Path) -> Iterator[Path]:
    """Removed at the end: the copy of a database can be gigabytes."""
    work.mkdir(parents=True, exist_ok=True, mode=0o700)
    with tempfile.TemporaryDirectory(dir=work, ignore_cleanup_errors=True) as tmp:
        isolate_engine(Path(tmp))
        yield Path(tmp)


def _end_with(parent: int) -> None:
    """Ends this process, and those it started, once `parent` is gone. An app that is killed cannot do it, and its next
    run would then have two helpers at work."""
    def watch() -> None:
        while os.getppid() == parent:
            time.sleep(0.5)
        if os.getpgrp() == os.getpid():
            os.killpg(0, signal.SIGKILL)
        os._exit(1)

    threading.Thread(target=watch, daemon=True).start()


def _run(a: argparse.Namespace) -> dict:
    if a.parent is not None:
        _end_with(a.parent)
    if a.command == "retired":
        return {"ids": _retired(a.db, a.work)}
    if not a.source.is_dir():
        raise Refused("no_source")
    targets = [a.out if a.command == "stage" else a.work, *([a.out] if a.command == "sessions" else []), *([a.home] if a.command == "tasks" else [])]
    _outside(a.source, *targets)
    source = importlib.import_module(SOURCES[a.kind]).open_source(a.source)
    for folder in source.other_folders:
        _outside(folder, *targets)
    if a.command == "stage":
        a.out.mkdir(parents=True, exist_ok=True, mode=0o700)
        if any(a.out.iterdir()):
            raise Refused("not_empty")
        return source.stage(a.agent, a.out, a.with_keys)
    with _own_folder(a.work) as work:
        if a.command == "scan":
            return {"agents": source.scan(work)}
        if a.command == "tasks":
            if not a.home.is_dir() or not isinstance(a.bots, dict) or not hasattr(source, "tasks"):
                raise Refused("usage")
            return source.tasks(work, a.home, a.bots)
        return source.sessions(a.agent, work, a.out, a.since, a.automatic)


def _retired(db: Path, work: Path) -> list[str]:
    if not db.exists():
        return []
    with _own_folder(work) as tmp:
        prefix = retired_prefix()
        query = "SELECT substr(key, ?) FROM state_meta WHERE substr(key, 1, ?) = ? ORDER BY key"
        args = (len(prefix) + 1, len(prefix), prefix)

        def read(c: sqlite3.Connection) -> list[str]:
            # A bot that never ran has an empty file: the engine makes its tables when it first writes.
            if not c.execute("SELECT 1 FROM sqlite_master WHERE name = 'state_meta'").fetchone():
                return []
            return [r[0] for r in c.execute(query, args)]

        return query_source(db, tmp, read)


def _place(e: BaseException) -> str:
    tb = e.__traceback__
    while tb is not None and tb.tb_next is not None:
        tb = tb.tb_next
    return f"{os.path.basename(tb.tb_frame.f_code.co_filename)}:{tb.tb_lineno}" if tb is not None else "?"


def main(argv: list[str]) -> int:
    os.umask(0o077)
    # What the engine prints or logs could hold content, so only our own two lines reach the caller.
    stdout, stderr = os.dup(1), os.dup(2)
    with open(os.devnull, "w") as null:
        os.dup2(null.fileno(), 1)
        os.dup2(null.fileno(), 2)
    logging.disable(logging.CRITICAL)
    warnings.simplefilter("ignore")
    try:
        answer = {"ok": True, **_run(_parser().parse_args(argv))}
    except Refused as e:
        answer = {"ok": False, "error": e.code}
    except Exception as e:  # noqa: BLE001 - its text could hold content
        answer = {"ok": False, "error": "engine" if isinstance(e, ImportError) else "failed"}
        with contextlib.suppress(OSError):
            os.write(stderr, f"nisso_import: {type(e).__name__} at {_place(e)}\n".encode())
    with open(stdout, "w", encoding="ascii") as out:
        out.write(json.dumps(answer) + "\n")
    return 0 if answer["ok"] else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
