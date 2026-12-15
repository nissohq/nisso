"""A Hermes Agent install as an import source. See nisso_import.py for the commands and their output."""

from __future__ import annotations

import contextlib
import hashlib
import json
import os
import re
import sqlite3
import time
from dataclasses import dataclass, replace
from pathlib import Path
from typing import Any

from board_tasks import copy_tasks, count_tasks
from import_shared import (
    AUTOMATIC, DAY, Problems, Refused, Skill, copy_database, copy_file, copy_if_there, engine_schema, find_skills, homes,
    json_line, load_yaml, names_folder, parse_env, part_of, query_source, read_text, settle_secrets, stage_skills, time_or_zero,
    write_json,
)

MAIN = "default"
# As the engine itself tells an agent from a stray folder under profiles/ (hermes_constants.py).
_AGENT_ID = re.compile(r"[a-z0-9][a-z0-9_-]{0,63}")
_AGENT_FILES = ("config.yaml", ".env", "SOUL.md", "profile.yaml", "auth.json", "state.db")
# "\n§\n" in the engine; a file edited on Windows has CRLF.
_ENTRY_DELIMITER = re.compile(r"\r?\n§\r?\n")
_CACHES = {"__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache"}
_MEMORY_FILES = ("MEMORY.md", "USER.md")
_TELEGRAM_ENV = (
    "TELEGRAM_BOT_TOKEN", "TELEGRAM_ALLOWED_USERS", "TELEGRAM_ALLOW_ALL_USERS", "TELEGRAM_HOME_CHANNEL",
    "TELEGRAM_HOME_CHANNEL_NAME",
)
# The other channels and the variables that switch each on, all of a group together: ENV_ENABLE_CREDENTIALS or
# requires_env of plugins/platforms/*, and the rows of left_core_migration for those that left the engine.
_CHANNELS: dict[str, tuple[tuple[str, ...], ...]] = {
    "bluebubbles": (("BLUEBUBBLES_SERVER_URL", "BLUEBUBBLES_PASSWORD"),),
    "buzz": (("BUZZ_RELAY_URL", "BUZZ_PRIVATE_KEY"),),
    "dingtalk": (("DINGTALK_CLIENT_ID", "DINGTALK_CLIENT_SECRET"),),
    "discord": (("DISCORD_BOT_TOKEN",),),
    "email": (("EMAIL_ADDRESS", "EMAIL_PASSWORD", "EMAIL_IMAP_HOST", "EMAIL_SMTP_HOST"),),
    "feishu": (("FEISHU_APP_ID", "FEISHU_APP_SECRET"),),
    "google_chat": (("GOOGLE_CHAT_SERVICE_ACCOUNT_JSON",),),
    "homeassistant": (("HASS_TOKEN",),),
    "irc": (("IRC_SERVER", "IRC_CHANNEL", "IRC_NICKNAME"),),
    "line": (("LINE_CHANNEL_ACCESS_TOKEN", "LINE_CHANNEL_SECRET"),),
    "matrix": (("MATRIX_ACCESS_TOKEN",), ("MATRIX_PASSWORD",)),
    "mattermost": (("MATTERMOST_TOKEN",),),
    "ntfy": (("NTFY_TOPIC",),),
    "photon": (("PHOTON_PROJECT_ID", "PHOTON_PROJECT_SECRET"),),
    "qqbot": (("QQ_APP_ID", "QQ_CLIENT_SECRET"),),
    "raft": (("RAFT_PROFILE",),),
    "signal": (("SIGNAL_HTTP_URL",),),
    "simplex": (("SIMPLEX_WS_URL",),),
    "slack": (("SLACK_BOT_TOKEN",),),
    "sms": (("TWILIO_ACCOUNT_SID",),),
    "teams": (("TEAMS_CLIENT_ID", "TEAMS_CLIENT_SECRET", "TEAMS_TENANT_ID"),),
    "wecom": (("WECOM_BOT_ID", "WECOM_SECRET"),),
    "wecom_callback": (("WECOM_CALLBACK_CORP_ID", "WECOM_CALLBACK_CORP_SECRET"),),
    "weixin": (("WEIXIN_ACCOUNT_ID", "WEIXIN_TOKEN"),),
    "whatsapp": (("WHATSAPP_ENABLED",),),
    "whatsapp_cloud": (("WHATSAPP_CLOUD_PHONE_NUMBER_ID", "WHATSAPP_CLOUD_ACCESS_TOKEN"),),
    "yuanbao": (("YUANBAO_APP_ID", "YUANBAO_APP_SECRET"),),
}
# Under `platforms` too, but no one chats there; Telegram is imported.
_NO_CHANNEL = {"telegram", "local", "api_server", "webhook", "msgraph_webhook", "relay"}
# The user's own words in a job: never changed, so never searched for secrets either.
_JOB_TEXT = {"id", "name", "prompt", "skill", "skills", "schedule", "schedule_display"}
# They would make the engine ask for the old provider's sign-in, or hold the old install's paths.
_CLEARED = ("model", "model_config", "billing_provider", "billing_base_url", "billing_mode", "system_prompt")


@dataclass(frozen=True)
class Agent:
    id: str
    home: Path

    @property
    def main(self) -> bool:
        return self.id == MAIN


class EngineSource:
    other_folders: tuple[Path, ...] = ()

    def __init__(self, root: Path):
        self.root = root
        if not root.is_dir():
            raise Refused("no_source")

    # --- the commands

    def scan(self, work: Path) -> list[dict]:
        return [self._scan_agent(a, work) for a in self._agents()]

    def stage(self, agent_id: str, out: Path, with_keys: bool) -> dict:
        """Writes the stage folder. Returns the parts that could not be read and what was left out of the skills."""
        agent = self._agent(agent_id)
        problems = Problems()
        with problems.part("soul"):
            copy_if_there(agent.home / "SOUL.md", out / "SOUL.md")
        self._stage_memories(agent, out, problems)
        left_out = stage_skills(_skills(agent.home / "skills", problems), out / "skills", problems)

        env, config = self._settings(agent, problems)
        label = self._label(agent, problems)
        servers, missing, secrets = {}, {}, {}
        for name, server in _mcp_servers(config, problems):
            with problems.part("config"):
                servers[name], lost = settle_secrets(server, env, with_keys)
                if lost:
                    missing[name] = lost
                if places := settle_secrets(server, env, False)[1]:
                    secrets[name] = places
        toolsets = None
        with problems.part("config"):
            toolsets = _toolsets(config)
        write_json(out / "config.json", {**label, "toolsets": toolsets, "mcp_servers": servers, "missing_keys": missing, "secret_places": secrets})

        jobs, missing, no_script = [], {}, []
        for job in self._jobs(agent, problems):
            staged = None
            with problems.part("cron"):
                rest, lost = settle_secrets({k: v for k, v in job.items() if k not in _JOB_TEXT}, {}, with_keys)
                staged = {k: v if k in _JOB_TEXT else rest[k] for k, v in job.items()}
            if staged is None:
                continue
            if lost:
                missing[str(job.get("id"))] = lost
            for field in ("script", "monitor_script"):
                if job.get(field):
                    name = None
                    with problems.part("cron"):
                        name = _stage_script(agent.home / "scripts", staged[field], out / "scripts")
                    if name is None:
                        no_script.append({"id": job.get("id"), "name": job.get("name"), "script": staged[field]})
                    else:
                        staged[field] = name
            jobs.append(staged)
        write_json(out / "cron.json", {"jobs": jobs, "missing_keys": missing, "missing_scripts": no_script})

        telegram, lost = settle_secrets(self._telegram(config, env, problems), env, with_keys)
        write_json(out / "telegram.json", {"env": telegram, "missing_keys": lost})

        hindsight = self._hindsight(agent, problems)
        if hindsight is not None:
            with problems.part("hindsight"):
                settled, lost = settle_secrets(hindsight, env, with_keys)
                write_json(out / "hindsight.json", {**settled, "missing_keys": lost})
        return {"problems": problems, "left_out": left_out, "not_brought": []}

    def sessions(self, agent_id: str, work: Path, out: Path, since: float | None, automatic: bool) -> dict:
        db = self._agent(agent_id).home / "state.db"
        done: dict[str, Any] = {"sessions": 0, "messages": 0, "failed": []}
        part = part_of(out)
        try:
            with open(part, "w", encoding="ascii") as f:
                if db.exists():
                    copy = work / "state.db"
                    copy_database(db, copy)
                    self._export(copy, f, since, automatic, done)
            os.replace(part, out)
        finally:
            part.unlink(missing_ok=True)
        return done

    def tasks(self, work: Path, home: Path, bots: dict[str, str]) -> dict:
        return copy_tasks(self.root, home, bots, work)

    # --- agents

    def _agents(self) -> list[Agent]:
        agents = [Agent(MAIN, self.root)]
        profiles = self.root / "profiles"
        with contextlib.suppress(OSError):
            for d in sorted(profiles.iterdir()):
                # The engine leaves a file in .deleted/ for an agent whose folder a late writer made again.
                if (
                    d.name != MAIN and _AGENT_ID.fullmatch(d.name) and d.is_dir()
                    and any((d / f).exists() for f in _AGENT_FILES) and not (profiles / ".deleted" / d.name).exists()
                ):
                    agents.append(Agent(d.name, d))
        return agents

    def _agent(self, agent_id: str) -> Agent:
        for a in self._agents():
            if a.id == agent_id:
                return a
        raise Refused("no_agent")

    def _scan_agent(self, agent: Agent, work: Path) -> dict:
        problems = Problems()
        env, config = self._settings(agent, problems)
        label = self._label(agent, problems)
        has_soul, entries = False, 0
        with problems.part("soul"):
            soul = agent.home / "SOUL.md"
            has_soul = soul.exists() and bool(soul.read_bytes().strip())
        for file in _MEMORY_FILES:
            with problems.part("memories"):
                entries += len(_entries(agent.home / "memories" / file))
        skills = _skills(agent.home / "skills", problems)
        mcp = []
        for name, server in _mcp_servers(config, problems):
            with problems.part("config"):
                filled, _ = settle_secrets(server, env, True)
                mcp.append({
                    "name": name,
                    "needs_keys": bool(settle_secrets(server, env, False)[1]),
                    "uses_source_path": self._is_inside_source([server, filled]),
                })
        channels = _channels({}, env)
        with problems.part("config"):
            channels = _channels(config, env)
        nisso = 0
        with problems.part("nisso_memory"):
            memory = agent.home / "nisso_memory" / "memory.db"
            if memory.exists():
                nisso = query_source(memory, work, lambda c: c.execute("SELECT count(*) FROM memories").fetchone()[0])
        tasks = 0
        if agent.main:
            tasks, is_whole = count_tasks(self.root, work)
            if not is_whole:
                problems.append("tasks")
        self._hindsight(agent, problems)  # only to say early that it cannot be read
        sessions, sessions_error = _count_sessions(agent.home / "state.db", work)
        return {
            "id": agent.id,
            "main": agent.main,
            **label,
            "has_soul": has_soul,
            "skills": [{"id": s.id, "name": s.name, "bundled": s.bundled} for s in skills],
            "mcp": mcp,
            "memories": {"files": entries, "nisso": nisso},
            "sessions": sessions,
            "sessions_error": sessions_error,
            "schedules": len(self._jobs(agent, problems)),
            "tasks": tasks,
            "telegram": bool(settle_secrets(self._telegram(config, env, problems), env, True)[0].get("TELEGRAM_BOT_TOKEN")),
            "channels": channels,
            "problems": problems,
        }

    # --- settings

    def _settings(self, agent: Agent, problems: Problems) -> tuple[dict[str, str], dict]:
        env, config = {}, {}
        with problems.part("env"):
            env = parse_env(read_text(agent.home / ".env"))
        with problems.part("config"):
            config = load_yaml(read_text(agent.home / "config.yaml"))
        return env, config

    def _telegram(self, config: dict, env: dict[str, str], problems: Problems) -> dict[str, str]:
        with problems.part("config"):
            return _telegram(config, env)
        return _telegram({}, env)

    def _label(self, agent: Agent, problems: Problems) -> dict[str, str]:
        meta: dict = {}
        with problems.part("profile"):
            meta = load_yaml(read_text(agent.home / "profile.yaml"))
        return {
            "name": str(meta.get("display_name") or "").strip() or agent.id,
            "description": str(meta.get("description") or "").strip(),
        }

    def _is_inside_source(self, value: Any) -> bool:
        """Whether any text in `value` names a path in the old install."""
        return names_folder(value, [self.root], ["HERMES_HOME"])

    def _hindsight(self, agent: Agent, problems: Problems) -> dict | None:
        """Where the agent's Hindsight memories are; an agent without its own file uses the main one's. What is not
        text, or empty, counts as not set. The app finds the banks by the same rules, and goes by its own answer
        (main/importer/hindsight.ts, sourceBanks)."""
        for home in dict.fromkeys((agent.home, self.root)):
            file = home / "hindsight" / "config.json"
            if not file.exists():
                continue
            with problems.part("hindsight"):
                config = json.loads(read_text(file))
                if not isinstance(config, dict):
                    raise ValueError("not a mapping")

                def text(owner: Any, key: str) -> str:
                    value = owner.get(key) if isinstance(owner, dict) else None
                    return value if isinstance(value, str) else ""

                older = config["banks"].get("hermes") if isinstance(config.get("banks"), dict) else None
                # The plugin's own order and standard name.
                bank = text(config, "bank_id") or text(config, "bankId") or text(older, "bankId") or "hermes"
                shared = text(config, "shared_bank_id")
                found = {
                    "api_url": text(config, "api_url").rstrip("/"), "bank_id": bank,
                    "shared_bank_id": "" if shared == bank else shared, "api_key": text(config, "api_key"),
                }
                return {k: v for k, v in found.items() if v}
            return None
        return None

    def _jobs(self, agent: Agent, problems: Problems) -> list[dict]:
        with problems.part("cron"):
            text = read_text(agent.home / "cron" / "jobs.json")
            if not text.strip():
                return []
            data = json.loads(text, strict=False)  # the engine accepts raw control characters too
            jobs = data.get("jobs", []) if isinstance(data, dict) else data
            if isinstance(jobs, dict):
                jobs = [{**j, "id": j.get("id") or k} for k, j in jobs.items() if isinstance(j, dict)]
            if not isinstance(jobs, list):
                raise ValueError("no list of jobs")
            return [j for j in jobs if isinstance(j, dict)]
        return []

    # --- content

    def _stage_memories(self, agent: Agent, out: Path, problems: Problems) -> None:
        (out / "memories").mkdir()
        with open(out / "memories" / "entries.jsonl", "w", encoding="ascii") as f:
            for file in _MEMORY_FILES:
                source = agent.home / "memories" / file
                with problems.part("memories"):
                    copy_if_there(source, out / "memories" / file)
                    f.writelines(json_line({"content": e, "file": file}) + "\n" for e in _entries(source))
        with problems.part("nisso_memory"):
            db = agent.home / "nisso_memory" / "memory.db"
            if db.exists():
                copy_database(db, out / "nisso_memory.db")

    def _export(self, copy: Path, f, since: float | None, automatic: bool, done: dict) -> None:
        try:
            with contextlib.closing(sqlite3.connect(copy)) as conn:
                _check_schema(conn)
                rows = _session_rows(conn)
            chosen = [r for r in rows if automatic or r.source not in AUTOMATIC]
            if since is not None:
                chosen = _active_since(chosen, since)
            chosen = _parents_first(chosen)
        except (ImportError, Refused):
            raise
        except Exception as e:  # any type can stand in a damaged database
            raise Refused("unreadable") from e

        from hermes_state import SessionDB  # noqa: PLC0415 - only the core pack has it

        db = SessionDB(copy)
        try:
            for row in chosen:
                try:
                    session = db.export_session(row.id, include_inactive=True)
                    session.pop("timings", None)
                    for name in _CLEARED:
                        session[name] = None
                    cwd = session.get("cwd")
                    if cwd and self._is_inside_source([cwd, os.path.realpath(cwd)]):
                        session["cwd"] = None
                    line, messages = json_line(session), len(session["messages"])
                except Exception:  # noqa: BLE001 - one damaged conversation must not stop the others
                    done["failed"].append(str(row.id))
                    continue
                f.write(line + "\n")
                done["sessions"] += 1
                done["messages"] += messages
        finally:
            db.close()


def open_source(root: Path) -> EngineSource:
    return EngineSource(root)


# --- small readers


def _entries(path: Path) -> list[str]:
    """The entries of a memory file, each exactly as it stands there."""
    return [e for e in _ENTRY_DELIMITER.split(read_text(path)) if e.strip()]


def _mcp_servers(config: dict, problems: Problems) -> list[tuple[str, dict]]:
    servers = config.get("mcp_servers") or {}
    with problems.part("config"):
        good = [(str(k), v) for k, v in servers.items() if isinstance(v, dict)]
        if len(good) == len(servers):
            return good
        problems.append("config")
        return good
    return []


def _toolsets(config: dict) -> list[str] | None:
    """The tools of the agent in the app's own chats, or None for the engine's default."""
    platforms = config.get("platform_toolsets")
    chosen = platforms.get("cli") if isinstance(platforms, dict) else None
    return [str(t) for t in chosen] if isinstance(chosen, list) else None


def _telegram(config: dict, env: dict[str, str]) -> dict[str, str]:
    """The bot's settings under their `.env` names, from config.yaml and, first, from `.env`."""
    found: dict[str, Any] = {}
    gateway = config.get("gateway")
    blocks = [config.get("platforms"), gateway.get("platforms") if isinstance(gateway, dict) else None, config]
    for block in (b.get("telegram") for b in blocks if isinstance(b, dict)):
        if not isinstance(block, dict):
            continue
        home = block.get("home_channel")
        home = home if isinstance(home, dict) else {"chat_id": home}
        allowed = block.get("allow_from")
        for name, value in {
            "TELEGRAM_BOT_TOKEN": block.get("token"),
            "TELEGRAM_ALLOWED_USERS": ",".join(map(str, allowed)) if isinstance(allowed, list) else allowed,
            "TELEGRAM_HOME_CHANNEL": home.get("chat_id"),
            "TELEGRAM_HOME_CHANNEL_NAME": home.get("name"),
        }.items():
            if value not in (None, ""):
                found.setdefault(name, str(value))
    found.update({n: env[n] for n in _TELEGRAM_ENV if env.get(n)})
    return found


def _channels(config: dict, env: dict[str, str]) -> list[str]:
    """The names of the messaging channels but Telegram that are switched on or have what they sign in with."""
    def on(value: Any) -> bool:
        return str(value).strip().lower() in ("true", "1", "yes", "on")

    found = {
        name for name, groups in _CHANNELS.items()
        if any(all(on(env.get(v)) if v == "WHATSAPP_ENABLED" else env.get(v, "").strip() for v in group) for group in groups)
    }
    gateway = config.get("gateway")
    for blocks in (config.get("platforms"), gateway.get("platforms") if isinstance(gateway, dict) else None, config):
        for key, block in blocks.items() if isinstance(blocks, dict) else ():
            name = str(key).strip().lower().removesuffix("-platform")  # a plugin's own name for itself
            # Other things stand beside the channels at the top of the file, so only known names count there.
            if not isinstance(block, dict) or (blocks is config and name not in _CHANNELS):
                continue
            login = settle_secrets({k: block.get(k) for k in ("token", "api_key")}, env, True)[0]
            if re.fullmatch(r"[a-z0-9_-]{1,40}", name) and (on(block.get("enabled")) or any(login.values())):
                found.add(name)
    return sorted(found - _NO_CHANNEL)


def _stage_script(scripts: Path, script: Any, out: Path) -> str | None:
    """Copies a job's script and returns its name under scripts/, or None when the engine would not run it either:
    it is not there, or it lies outside that folder, also through a link."""
    if not isinstance(script, str) or "\0" in script:
        return None
    root = Path(os.path.realpath(scripts))
    for path in [Path(h + script[1:]) for h in homes()] if script.startswith("~/") else [scripts / script]:
        real = Path(os.path.realpath(path))
        if not real.is_relative_to(root) or not real.is_file():
            continue
        # The name the job uses, also for a link; a path that goes around some other way gets the file's own name.
        named = Path(os.path.normpath(path))
        name = named.relative_to(scripts) if named.is_relative_to(scripts) else real.relative_to(root)
        target = out / name
        target.parent.mkdir(parents=True, exist_ok=True)
        copy_file(real, target)
        return name.as_posix()
    return None


# --- skills


def _skills(root: Path, problems: Problems) -> list[Skill]:
    skills, origins = find_skills(root, problems), {}
    with problems.part("skills"):
        origins = _origins(root) if skills else {}
    out = []
    for s in skills:
        with problems.part("skills"):
            out.append(replace(s, bundled=_is_unchanged(s.dir, origins.get(s.name, ""))))
    return out


def _origins(root: Path) -> dict[str, str]:
    """`.bundled_manifest`: "name:hash of the folder as it was shipped" per line."""
    lines = (line.partition(":") for line in read_text(root / ".bundled_manifest").splitlines())
    return {name.strip(): origin.strip() for name, _, origin in lines}


def _is_unchanged(folder: Path, origin: str) -> bool:
    """The engine's own check (tools/skills_sync.py): the folder's hash, without or with caches, is the shipped one."""
    return bool(origin) and origin in (_folder_hash(folder, False), _folder_hash(folder, True))


def _folder_hash(folder: Path, caches: bool) -> str:
    md5 = hashlib.md5(usedforsecurity=False)
    for p in sorted(folder.rglob("*")):
        if (caches or not _is_cache(p, folder)) and p.is_file():
            md5.update(str(p.relative_to(folder)).encode())
            md5.update(p.read_bytes())
    return md5.hexdigest()


def _is_cache(path: Path, folder: Path) -> bool:
    if any(part in _CACHES for part in path.relative_to(folder).parts[:-1]):
        return True
    return path.suffix in (".pyc", ".pyo") and path.with_suffix(".py").is_file()


# --- conversations


@dataclass(frozen=True)
class SessionRow:
    id: str
    source: str
    parent: str | None
    started: float
    last_active: float
    compressed: bool  # ended by compression: the conversation goes on in a child
    fork: bool  # a conversation of its own that only began from its parent


def _session_rows(conn: sqlite3.Connection) -> list[SessionRow]:
    """Oldest first. Last activity is the latest of the session's own note, its newest message and its start."""
    columns = {r[1] for r in conn.execute("PRAGMA table_info(sessions)")}
    noted, reason, config = (c if c in columns else "NULL" for c in ("last_activity_at", "end_reason", "model_config"))
    # Answered from the index on (session_id, timestamp), without reading any message.
    newest = dict(conn.execute("SELECT session_id, max(timestamp) FROM messages WHERE timestamp BETWEEN 0 AND 1e11 GROUP BY session_id"))
    rows = conn.execute(f"SELECT id, source, parent_session_id, started_at, {noted}, {reason}, {config} FROM sessions")
    out = [
        SessionRow(i, source, parent, time_or_zero(started), max(map(time_or_zero, (started, noted_at, newest.get(i)))),
                   ended == "compression", source == "tool" or _is_fork(parent, settings))
        for i, source, parent, started, noted_at, ended, settings in rows
    ]
    return sorted(out, key=lambda r: (r.started, r.id))


def _is_fork(parent: str | None, model_config: Any) -> bool:
    """The engine's rule (_is_explicit_fork_child_row): a mark names the parent. One that names another is inherited."""
    if not parent or not isinstance(model_config, str):
        return False
    try:
        config = json.loads(model_config)
    except ValueError:
        return False
    return isinstance(config, dict) and parent in [config.get(k) for k in ("_branched_from", "_delegate_from", "_reset_from")]


def _active_since(rows: list[SessionRow], since: float) -> list[SessionRow]:
    """The conversations active since then, each with its earlier parts that ended in compression. Keeps the order."""
    by_id = {r.id: r for r in rows}
    taken: set[str] = set()
    for row in rows:
        at = row if row.last_active >= since else None
        while at is not None and at.id not in taken:
            taken.add(at.id)
            parent = by_id.get(at.parent) if at.parent and not at.fork else None
            at = parent if parent is not None and parent.compressed else None
    return [r for r in rows if r.id in taken]


def _parents_first(rows: list[SessionRow]) -> list[SessionRow]:
    """The order of `rows`, but a parent that is among them comes before its child whatever their times say."""
    by_id = {r.id: r for r in rows}
    out: dict[str, SessionRow] = {}
    for row in rows:
        chain: dict[str, SessionRow] = {}
        at: SessionRow | None = row
        while at is not None and at.id not in out and at.id not in chain:
            chain[at.id] = at
            at = by_id.get(at.parent) if at.parent else None
        for r in reversed(chain.values()):
            out[r.id] = r
    return list(out.values())


def _check_schema(conn: sqlite3.Connection) -> None:
    """The engine opens a newer database without a word and may misread it."""
    version = conn.execute("SELECT max(version) FROM schema_version").fetchone()[0]
    if int(version or 0) > engine_schema():
        raise Refused("newer_schema")


def _count_sessions(db: Path, work: Path) -> tuple[dict[str, int], str | None]:
    counts = {"people": 0, "automatic": 0, "people_90d": 0}
    if not db.exists():
        return counts, None

    def read(conn: sqlite3.Connection) -> list[SessionRow]:
        _check_schema(conn)
        return _session_rows(conn)

    try:
        rows = query_source(db, work, read)
        people = [r for r in rows if r.source not in AUTOMATIC]
        recent = _active_since(people, time.time() - 90 * DAY)
    except ImportError:
        raise
    except Refused as e:
        return counts, e.code
    except Exception:  # noqa: BLE001 - any type can stand in a damaged database
        return counts, "unreadable"
    return {"people": len(people), "automatic": len(rows) - len(people), "people_90d": len(recent)}, None
