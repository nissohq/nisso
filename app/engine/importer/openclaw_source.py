"""An OpenClaw install as an import source. See nisso_import.py for the commands and their output.

Texts, memories and conversations are copied here, word for word. The official importer (vendor/) would reword them, so it
only gets copies of the skills and the shape of the MCP servers, never a secret."""

from __future__ import annotations

import contextlib
import filecmp
import json
import os
import re
import shutil
import sqlite3
import stat
import subprocess
import sys
import tempfile
from dataclasses import dataclass, field, replace
from datetime import datetime
from pathlib import Path
from typing import Any

from import_shared import (
    Problems, Refused, Skill, find_skills, homes, is_same_file, json_line, load_yaml, names_folder, query_source,
    read_text, settle_secrets, stage_skills, texts_in, write_json,
)
from openclaw_sessions import count_sessions, export_sessions, has_transcripts
from openclaw_settings import HOME_NAMES, load_env, load_json5, load_settings, missing_ref, plain_refs

_SCRIPT = Path(__file__).resolve().parent / "vendor" / "openclaw_to_hermes.py"
_INCLUDE = "skills,shared-skills,mcp-servers"
_SCRIPT_SECONDS = 600
_AGENT_ID = re.compile(r"[a-z0-9][a-z0-9_-]{0,63}")
_SYSTEM_AGENTS = {"openclaw", "crestodian"}  # OpenClaw's own, for its setup
_PERSONA = ("SOUL.md", "IDENTITY.md", "AGENTS.md")
_DAILY = re.compile(r"(\d{4})-(\d{2})-(\d{2})(?:-.*)?\.md", re.I)
# Under `channels` too, but no one chats there. Two have another name in the engine.
_NO_CHANNEL = {"telegram", "defaults", "modelByChannel", "webchat"}
_CHANNEL_NAMES = {"msteams": "teams", "googlechat": "google_chat"}
# A variable that switches a channel on without any settings, for its standard account.
_CHANNEL_VARIABLES = {
    "DISCORD_BOT_TOKEN": "discord", "SLACK_BOT_TOKEN": "slack", "MATRIX_ACCESS_TOKEN": "matrix", "MATRIX_PASSWORD": "matrix",
    "MATTERMOST_BOT_TOKEN": "mattermost", "LINE_CHANNEL_ACCESS_TOKEN": "line", "IRC_HOST": "irc", "MSTEAMS_APP_ID": "msteams",
    "GOOGLE_CHAT_SERVICE_ACCOUNT": "googlechat", "GOOGLE_CHAT_SERVICE_ACCOUNT_FILE": "googlechat", "QQBOT_APP_ID": "qqbot",
    "NOSTR_PRIVATE_KEY": "nostr", "ZALO_BOT_TOKEN": "zalo", "SYNOLOGY_CHAT_TOKEN": "synology-chat",
    "NEXTCLOUD_TALK_BOT_SECRET": "nextcloud-talk",
}
# A binding with one of these is about one chat, not about the bot.
_ONE_CHAT = ("peer", "parentPeer", "guildId", "teamId", "roles")


@dataclass(frozen=True)
class Agent:
    id: str
    main: bool
    workspace: Path
    folder: Path  # of its database
    home: Path  # under agents/, as it is really spelled
    entry: dict = field(default_factory=dict)
    lost: bool = False  # the settings name a workspace that is not there

    @property
    def sessions(self) -> Path:
        return self.folder / "openclaw-agent.sqlite"

    @property
    def transcripts(self) -> Path:
        return self.home / "sessions"


class OpenClawSource:
    def __init__(self, root: Path):
        self.root = root
        if not root.is_dir():
            raise Refused("no_source")
        self._problems = Problems()  # of the settings, so of every agent
        self._config = load_settings(root, self._problems)
        self._env = load_env(root, self._config, self._problems)
        self._agents = self._find_agents()

    @property
    def other_folders(self) -> list[Path]:
        """Not a workspace that is the whole home folder: the app's own folder lies in there."""
        around = {p for h in homes() for p in (Path(h).resolve(), *Path(h).resolve().parents)}
        return [f for a in self._agents for f in (a.workspace, a.folder) if f.resolve() not in around]

    # --- the three commands

    def scan(self, work: Path) -> list[dict]:
        return [self._scan_agent(a, work) for a in self._agents]

    def stage(self, agent_id: str, out: Path, with_keys: bool) -> dict:
        """Writes the stage folder. Returns the parts that could not be read and what was left out of the skills."""
        agent, problems = self._agent(agent_id), self._new_problems(agent_id)
        persona = _persona(agent.workspace, problems)
        if persona:
            (out / "SOUL.md").write_bytes(persona)
        _stage_memories(agent.workspace, out / "memories", problems)

        skills, servers = self._skills(agent, problems), self._mcp_servers(problems)
        with tempfile.TemporaryDirectory(dir=out, prefix=".work-", ignore_cleanup_errors=True) as tmp:
            jobs = self._jobs(agent, Path(tmp), problems)
            converted, left_out, cut = _convert(skills, servers, Path(tmp), out / "skills", problems)
            telegram, dropped = self._telegram(agent, Path(tmp), problems)
        settled, missing, secrets = {}, {}, {}
        for name, server in converted.items():
            with problems.part("config"):
                settled[name], lost = settle_secrets(server, self._env, with_keys)
                if lost:
                    missing[name] = lost
                if places := settle_secrets(server, self._env, False)[1]:
                    secrets[name] = places
        write_json(out / "config.json", {**_label(agent, problems), "toolsets": None, "mcp_servers": settled, "missing_keys": missing, "secret_places": secrets})
        write_json(out / "cron.json", {"jobs": [], "missing_keys": {}, "missing_scripts": [], "importable": False, "names": jobs})
        telegram, lost = settle_secrets(telegram, self._env, with_keys)
        write_json(out / "telegram.json", {"env": telegram, "missing_keys": lost})
        not_brought = [
            *_other_texts(agent.workspace, problems),
            *self._skills_elsewhere(agent, problems),
            *(f"mcp_oauth:{name}" for name, s in servers.items() if s.oauth),
            *(f"mcp_fields:{name}" for name, s in servers.items() if s.unknown or name in cut),
            *dropped,
            *(["session_store"] if self._has_own_store(agent) else []),
        ]
        return {"problems": problems, "left_out": left_out, "not_brought": not_brought}

    def sessions(self, agent_id: str, work: Path, out: Path, since: float | None, automatic: bool) -> dict:
        agent = self._agent(agent_id)
        return export_sessions(agent.id, agent.sessions, agent.transcripts, work, out, since, automatic)

    # --- agents

    def _find_agents(self) -> list[Agent]:
        agents = _dict(self._config.get("agents"))
        defaults = _dict(agents.get("defaults"))
        listed = agents.get("entries")
        pairs = list(listed.items()) if isinstance(listed, dict) else [
            (e.get("id"), e) for e in _list(agents.get("list")) if isinstance(e, dict)]
        entries: dict[str, dict] = {}
        for name, entry in pairs:
            if _agent_id(name):
                entries.setdefault(_agent_id(name), _dict(entry))
        entries = entries or {"main": {}}

        # The agent that has the standard workspace, as OpenClaw picks it.
        if agents.get("ownership") == "explicit":
            chosen = [_agent_id(_dict(defaults.get("systemAgent")).get("agentId"))]
        else:
            chosen = [i for i, e in entries.items() if e.get("default") is True]
        owner = chosen[0] if len(chosen) == 1 and chosen[0] in entries else next(iter(entries)) if len(entries) == 1 else None
        main = owner or ("main" if "main" in entries else next(iter(entries)))

        found: dict[str, Path] = {}
        for folder in sorted(_folders(self.root / "agents"), key=lambda f: (f.name != _agent_id(f.name), f.name)):
            name = _agent_id(folder.name)
            if name:
                found.setdefault(name, folder)
        for name, folder in sorted(found.items()):
            if name not in entries and name not in _SYSTEM_AGENTS and (
                (folder / "agent" / "openclaw-agent.sqlite").exists() or has_transcripts(folder / "sessions")
            ):
                entries[name] = {}

        out = []
        for name, entry in entries.items():
            own, shared = entry.get("workspace"), defaults.get("workspace")
            standard = self._paths(shared) or [self.root / "workspace"]
            derived = [p / name for p in self._paths(shared)] + [self.root / f"workspace-{name}"]
            if self._paths(own):
                places, named = self._paths(own), True
            elif name == owner:
                places, named = standard, bool(self._paths(shared))
            else:  # older versions gave the standard one to the first agent
                places, named = derived + (standard if name == main else []), False
            workspace = next((p for p in places if p.is_dir()), places[0])
            home = found.get(name, self.root / "agents" / name)
            places = self._paths(entry.get("agentDir")) or [home / "agent"]
            folder = next((p for p in places if p.is_dir()), places[0])
            out.append(Agent(name, name == main, workspace, folder, home, entry, named and not workspace.is_dir()))
        return sorted(out, key=lambda a: not a.main)

    def _paths(self, value: Any) -> list[Path]:
        """What a path in the settings can mean here. `~` is first the folder that the install lies in: it may be a copy."""
        if not isinstance(value, str) or not value.strip():
            return []
        text = re.sub(r"\$\{(\w+)\}", lambda m: "~" if m[1] == "HOME" else self._env.get(m[1], m[0]), value.strip())
        if text != "~" and not text.startswith("~/"):
            return [self.root / text]
        near = [str(self.root.parent)] if self.root.name in HOME_NAMES else []
        return [Path(home + text[1:]) for home in dict.fromkeys([*near, *sorted(homes())])]

    def _agent(self, agent_id: str) -> Agent:
        for a in self._agents:
            if a.id == agent_id:
                return a
        raise Refused("no_agent")

    def _new_problems(self, agent_id: str) -> Problems:
        return Problems([*self._problems, *(["workspace"] if self._agent(agent_id).lost else [])])

    def _scan_agent(self, agent: Agent, work: Path) -> dict:
        problems = self._new_problems(agent.id)
        entries = 0
        for file in _memory_files(agent.workspace, problems):
            with problems.part("memories"):
                entries += len(cut_at_headings(file.read_bytes().decode()))
        mcp = []
        for name, server in self._mcp_servers(problems).items():
            with problems.part("config"):
                server = {**server.known, **server.more}
                filled, _ = settle_secrets(server, self._env, True)
                mcp.append({
                    "name": name,
                    "needs_keys": bool(settle_secrets(server, self._env, False)[1]),
                    "uses_source_path": names_folder(
                        [server, filled], [self.root, agent.workspace], ["OPENCLAW_STATE_DIR", "OPENCLAW_WORKSPACE_DIR"]),
                })
        telegram, _ = self._telegram(agent, work, problems)
        has_bot = bool(settle_secrets(telegram, self._env, True)[0].get("TELEGRAM_BOT_TOKEN"))
        sessions, sessions_error = count_sessions(agent.id, agent.sessions, agent.transcripts, work)
        return {
            "id": agent.id,
            "main": agent.main,
            **_label(agent, problems),
            "has_soul": bool(_persona(agent.workspace, problems)),
            "skills": [{"id": s.id, "name": s.name, "bundled": False} for s, _ in self._skills(agent, problems)],
            "mcp": mcp,
            "memories": {"files": entries, "nisso": 0},
            "sessions": sessions,
            "sessions_error": sessions_error,
            "schedules": len(self._jobs(agent, work, problems)),
            "tasks": 0,
            "telegram": has_bot,
            "channels": sorted([*self._channels(agent, problems), *(["telegram"] if telegram and not has_bot else [])]),
            "problems": problems,
        }

    # --- what an agent has

    def _skills(self, agent: Agent, problems: Problems) -> list[tuple[Skill, bool]]:
        """Each with whether it is a shared one. Of two with the same name the first is used, as OpenClaw does."""
        places = [(agent.workspace / "skills", False), (agent.workspace / ".agents" / "skills", False)]
        if agent.main:
            places.append((self.root / "skills", True))
        places.append((agent.folder / "workshop-skills", False))
        out: list[tuple[Skill, bool]] = []
        names, ids = set(), set()
        for place, shared in places:
            for skill in find_skills(place, problems, nested=False):
                if skill.name in names:
                    continue
                names.add(skill.name)
                # One folder deep, as the official importer reads them.
                flat = base = skill.dir.name
                n = 1
                while flat.lower() in ids:
                    n += 1
                    flat = f"{base}-{n}"
                ids.add(flat.lower())
                out.append((replace(skill, id=flat), shared))
        return sorted(out, key=lambda s: s[0].id)

    def _skills_elsewhere(self, agent: Agent, problems: Problems) -> list[str]:
        """Skills outside the install are not brought, only named. Nothing in them is read."""
        own = (agent.workspace / "skills", agent.workspace / ".agents" / "skills", self.root / "skills")
        out = []
        with problems.part("config"):
            listed = _list(_dict(_dict(self._config.get("skills")).get("load")).get("extraDirs"))
            places = [next((p for p in self._paths(d) if p.is_dir()), None) for d in listed]
            if any(p and not any(is_same_file(p, o) for o in own) and _holds_skill(p) for p in places):
                out.append("extra_skills")
        personal = self.root.parent / ".agents" / "skills"
        if not is_same_file(personal, own[1]) and _holds_skill(personal):
            out.append("personal_skills")
        return out

    def _has_own_store(self, agent: Agent) -> bool:
        """Whether the settings keep the conversations in another place than the one that is read."""
        store = _dict(self._config.get("session")).get("store")
        places = self._paths(store.replace("{agentId}", agent.id)) if isinstance(store, str) else []
        return bool(places) and not any(
            is_same_file(p.parent, agent.transcripts) or p.parent == agent.transcripts for p in places)

    def _mcp_servers(self, problems: Problems) -> dict[str, _Server]:
        servers: dict[str, _Server] = {}
        with problems.part("config"):
            for name, server in (_dict(self._config.get("mcp")).get("servers") or {}).items():
                with problems.part("config"):
                    servers[name] = _server(plain_refs(server))
        return servers

    def _jobs(self, agent: Agent, work: Path, problems: Problems) -> list[str]:
        """The names of its scheduled jobs. Newer versions keep them in a database; a file may still hold older ones."""
        jobs: dict[str, tuple[Any, Any]] = {}
        with problems.part("cron"):
            db = self.root / "state" / "openclaw.sqlite"
            if db.exists():
                jobs.update({str(i): (name, owner) for i, name, owner in query_source(db, work, _database_jobs)})
        with problems.part("cron"):
            listed = load_json5(read_text(self.root / "cron" / "jobs.json") or "[]")
            for job in listed.get("jobs", []) if isinstance(listed, dict) else listed:
                jobs.setdefault(str(job.get("id")), (job.get("name"), job.get("agentId")))
        return [str(name or i) for i, (name, owner) in jobs.items() if self._known(owner) == agent.id]

    def _known(self, agent_id: Any) -> str:
        """That agent, or the main one when it names none that exists."""
        ids = [a.id for a in self._agents]
        return _agent_id(agent_id) if _agent_id(agent_id) in ids else ids[0]

    def _channels(self, agent: Agent, problems: Problems) -> list[str]:
        out = []
        with problems.part("config"):
            by_variable = {channel for name, channel in _CHANNEL_VARIABLES.items() if self._env.get(name)}
            for name, block in {**dict.fromkeys(sorted(by_variable), {}), **_dict(self._config.get("channels"))}.items():
                if not isinstance(block, dict) or not (block or name in by_variable):
                    continue
                if name in _NO_CHANNEL or block.get("enabled") is False:
                    continue
                accounts = list(_dict(block.get("accounts"))) or ["default"]
                standard = _standard_account(block, accounts)
                if any(self._owner(name, a, standard) == agent.id for a in accounts):
                    out.append(_CHANNEL_NAMES.get(name, name))
        return out

    def _owner(self, channel: str, account: str, standard: str) -> str:
        """The agent that answers on this account of a channel."""
        everywhere = None
        for b in _list(self._config.get("bindings")):
            match = _dict(_dict(b).get("match"))
            if match.get("channel") != channel or any(match.get(k) for k in _ONE_CHAT):
                continue
            wanted = match.get("accountId") or standard
            if wanted == account:
                return self._known(b.get("agentId"))
            if wanted == "*":
                everywhere = everywhere or self._known(b.get("agentId"))
        return everywhere or self._known(None)

    def _paired(self, account: str, work: Path, problems: Problems) -> list[Any]:
        """Who was let in by pairing: rows in the newer versions' database, one file per account before."""
        people: list[Any] = []
        folder = self.root / "credentials"
        for file in [folder / f"telegram-{account}-allowFrom.json", *([folder / "telegram-allowFrom.json"] if account == "default" else [])]:
            with problems.part("config"):
                people += _list(_dict(load_json5(read_text(file) or "{}")).get("allowFrom"))
        with problems.part("config"):
            db = self.root / "state" / "openclaw.sqlite"
            if db.exists():
                people += query_source(db, work, lambda conn: _database_paired(conn, account))
        return people

    def _telegram(self, agent: Agent, work: Path, problems: Problems) -> tuple[dict[str, str], list[str]]:
        """The token of the agent's bot and who may write to it, in the engine's variables, and the codes of what cannot
        come along. Empty without a bot."""
        env: dict[str, str] = {}
        dropped: list[str] = []
        with problems.part("config"):
            block = _dict(_dict(self._config.get("channels")).get("telegram"))
            accounts = {name: _dict(a) for name, a in _dict(block.get("accounts")).items()}
            if not accounts or self._token(block, {}, True):
                accounts.setdefault("default", {})
            standard = _standard_account(block, list(accounts))
            # One bot per agent: one that is switched on and the standard one first.
            for name, account in sorted(accounts.items(), key=lambda a: (a[1].get("enabled") is False, a[0] != standard)):
                token = self._token(block, account, name == "default")
                if not token or self._owner("telegram", name, standard) != agent.id:
                    continue
                if env:
                    if token != env["TELEGRAM_BOT_TOKEN"]:
                        dropped.insert(0, "telegram_second_bot")
                        break
                    continue
                both = {**block, **account}
                allowed = list(_list(both.get("allowFrom")))
                if both.get("dmPolicy") not in ("allowlist", "disabled"):  # with these, pairing does not let anyone in
                    allowed += self._paired(name, work, problems)
                listed = [re.sub(r"^(?:telegram|tg):", "", str(p).strip(), flags=re.I) for p in allowed]
                people = [p for p in dict.fromkeys(listed) if re.fullmatch(r"\d+", p)]  # the engine knows people by number only
                if any(p not in people for p in listed if p):
                    dropped.append("telegram_allowed_by_name")
                if both.get("groupAllowFrom") or both.get("groups"):
                    dropped.append("telegram_groups")
                env = {"TELEGRAM_BOT_TOKEN": token, **({"TELEGRAM_ALLOWED_USERS": ",".join(people)} if people else {})}
        return env, dropped

    def _token(self, block: dict, account: dict, standard: bool) -> str | None:
        """As OpenClaw looks for it. One that is set but cannot be had is a reference to nothing."""
        for settings in (account, block):
            if settings.get("tokenFile"):
                for file in self._paths(settings["tokenFile"]):
                    if file.is_file() and not file.is_symlink() and file.stat().st_size < 10_000:
                        return read_text(file).strip() or missing_ref(f"file {file}")
                return missing_ref(f"file {settings['tokenFile']}")
            token = plain_refs(settings.get("botToken"))
            if isinstance(token, str) and token.strip():
                return re.sub(r"^\$([A-Z][A-Z0-9_]*)$", r"${\1}", token.strip())
        return "${TELEGRAM_BOT_TOKEN}" if standard and self._env.get("TELEGRAM_BOT_TOKEN") else None


def open_source(root: Path) -> OpenClawSource:
    return OpenClawSource(root)


# --- small readers


def _dict(value: Any) -> dict:
    return value if isinstance(value, dict) else {}


def _list(value: Any) -> list:
    return value if isinstance(value, list) else []


def _folders(path: Path) -> list[Path]:
    with contextlib.suppress(OSError):
        return [p for p in path.iterdir() if p.is_dir()]
    return []


def _agent_id(name: Any) -> str:
    """As OpenClaw writes an agent's id, also in the name of its folder; "" when it is none."""
    text = re.sub(r"[^a-z0-9_-]+", "-", name.strip().lower()).strip("-")[:64] if isinstance(name, str) else ""
    return text if _AGENT_ID.fullmatch(text) else ""


def _label(agent: Agent, problems: Problems) -> dict[str, str]:
    """By the settings, else by what the agent wrote about itself in IDENTITY.md."""
    identity, own = _dict(agent.entry.get("identity")), {}
    with problems.part("persona"):
        own = _identity_fields(read_text(agent.workspace / "IDENTITY.md"))

    def first(*values: Any) -> str:
        return next((v.strip() for v in values if isinstance(v, str) and v.strip()), "")

    about = first(agent.entry.get("description"), identity.get("theme"), ", ".join(own[k] for k in ("creature", "vibe") if k in own))
    return {
        "name": first(agent.entry.get("name"), identity.get("name"), own.get("name"), agent.id),
        "description": about if len(about) <= 200 and len(about.splitlines()) < 2 else "",  # never cut
    }


# The questions in OpenClaw's own template, without the marks around them.
_PLACEHOLDERS = {
    "not set yet", "pick something you like", "ai? robot? familiar? ghost in the machine? something weirder?",
    "how do you come across? sharp? warm? chaotic? calm?",
}


def _identity_fields(text: str) -> dict[str, str]:
    """`- **Name:** value` lines, read as OpenClaw reads them."""
    out = {}
    for line in text.splitlines():
        label, colon, value = re.sub(r"^-\s*", "", line.strip()).partition(":")
        label = re.sub(r"[*_`]", "", label).strip().lower()
        if not colon or label not in ("name", "creature", "vibe"):
            continue
        value = re.sub(r"^[*_`]+(?=\s|$)", "", value.strip()).strip()  # the end of a bold "**Name:**"
        while m := re.fullmatch(r"(\*{1,2}|_{1,2}|`+)(.+)\1", value):
            value = m[2].strip()
        plain = re.sub(r"\s+", " ", value.strip("*_` ")).lower()
        if value and re.sub(r"^\((.*)\)$", r"\1", plain).strip() not in _PLACEHOLDERS:
            out[label] = value
    return out


def _standard_account(block: dict, accounts: list[str]) -> str:
    wanted = block.get("defaultAccount")
    return wanted if wanted in accounts else "default" if "default" in accounts else accounts[0]


def _database_jobs(conn: sqlite3.Connection) -> list[tuple]:
    has = {r[1] for r in conn.execute("PRAGMA table_info(cron_jobs)")}
    if not has:
        return []
    owner = [c for c in ("agent_id", "owner_agent_id") if c in has]
    return conn.execute(f"SELECT job_id, name, coalesce({', '.join([*owner, 'NULL', 'NULL'])}) FROM cron_jobs ORDER BY rowid").fetchall()


def _persona(workspace: Path, problems: Problems) -> bytes:
    """SOUL.md, IDENTITY.md and AGENTS.md as one text, each byte for byte: the engine only reads SOUL.md from an agent's
    own folder."""
    texts = []
    for name in _PERSONA:
        with problems.part("persona"):
            file = workspace / name
            raw = file.read_bytes() if file.is_file() else b""
            if raw.decode("utf-8-sig").strip():
                texts.append(raw)
    return b"\n\n".join(texts)


def _database_paired(conn: sqlite3.Connection, account: str) -> list[str]:
    has = {r[1] for r in conn.execute("PRAGMA table_info(channel_pairing_allow_entries)")}
    if not {"channel_key", "account_id", "entry"} <= has:
        return []
    query = "SELECT entry FROM channel_pairing_allow_entries WHERE channel_key = 'telegram' AND account_id = ? ORDER BY rowid"
    return [r[0] for r in conn.execute(query, (account,))]


def _holds_skill(place: Path) -> bool:
    """By the names of its folders and files only, as deep as OpenClaw looks."""
    for parent, dirs, files in os.walk(place):
        if "SKILL.md" in files:
            return True
        deep = len(Path(parent).relative_to(place).parts) >= 6
        dirs[:] = [] if deep else [d for d in dirs if not d.startswith(".") and d != "node_modules"]
    return False


def _is_blank(file: Path) -> bool:
    with contextlib.suppress(OSError):  # one that cannot be read is named too
        return file.stat().st_size < 65_536 and not file.read_bytes().strip()
    return False


def _other_texts(workspace: Path, problems: Problems) -> list[str]:
    """The names of the workspace's own texts that have no place in the engine. BOOTSTRAP.md is only for the first start."""
    brought = [workspace / n for n in (*_PERSONA, "MEMORY.md", "USER.md", "BOOTSTRAP.md")]
    out = []
    with problems.part("workspace"):
        for file in sorted(workspace.iterdir()) if workspace.is_dir() else ():
            if file.suffix.lower() != ".md" or not file.is_file() or any(is_same_file(file, b) for b in brought):
                continue
            if not _is_blank(file):
                out.append(file.name)
    with problems.part("memories"):
        out += _notes(workspace)[1]
    return out


# --- memories


def _memory_files(workspace: Path, problems: Problems) -> list[Path]:
    files = [workspace / "MEMORY.md", workspace / "USER.md"]
    with problems.part("memories"):
        files += _notes(workspace)[0]
    return [f for f in files if f.is_file()]


def _notes(workspace: Path) -> tuple[list[Path], list[str]]:
    """The notes in memory/ and the folders in it, and the names of what else is there: other kinds of files, and links that
    leave it. Hidden ones are some program's own."""
    top = workspace / "memory"
    real = Path(os.path.realpath(top))  # memory/ itself may be a link, to a synced folder for example
    notes, others = [], []

    def unreadable(error: OSError) -> None:
        raise error

    for parent, dirs, files in os.walk(real, onerror=unreadable) if top.is_dir() else ():
        dirs[:] = [d for d in dirs if not d.startswith(".")]
        for name in (*files, *(d for d in dirs if os.path.islink(os.path.join(parent, d)))):
            file = Path(parent, name)
            shown = top / file.relative_to(real)
            if name.startswith("."):
                continue
            if not Path(os.path.realpath(file)).is_relative_to(real):
                others.append(shown.relative_to(workspace).as_posix())
            elif file.is_file() and file.suffix.lower() == ".md":
                notes.append(shown)
            elif file.is_file() and not _is_blank(file):
                others.append(shown.relative_to(workspace).as_posix())
    return sorted(notes), sorted(others)


def _stage_memories(workspace: Path, out: Path, problems: Problems) -> None:
    out.mkdir()
    with open(out / "entries.jsonl", "w", encoding="ascii") as f:
        for file in _memory_files(workspace, problems):
            with problems.part("memories"):
                name = file.relative_to(workspace)
                (out / name).parent.mkdir(parents=True, exist_ok=True)
                raw = file.read_bytes()
                (out / name).write_bytes(raw)
                entry: dict[str, Any] = {"file": name.as_posix()}
                day = _DAILY.fullmatch(file.name) if len(name.parts) > 1 else None
                if day:
                    with contextlib.suppress(ValueError):  # no such day
                        entry["created_at"] = int(datetime(int(day[1]), int(day[2]), int(day[3]), 12).timestamp())
                f.writelines(json_line({"content": piece, **entry}) + "\n" for piece in cut_at_headings(raw.decode()))


_HEADING = re.compile(r" {0,3}#{1,6}(?:[ \t]|\r?\n?$)")
# Also in a list or a quote. After ``` no other ` may follow on the line: that is code within a sentence.
_FENCE = re.compile(r"(?:[ \t>]|[-*+][ \t]|\d{1,9}[.)][ \t])*(`{3,}(?=[^`]*$)|~{3,})")


def cut_at_headings(text: str) -> list[str]:
    """The text in pieces that begin at its headings. Joined they give the same text; a blank text has none."""
    pieces, fence = [""], ""
    for line in re.findall(r"[^\n]*\n|[^\n]+", text):
        if fence:
            if re.fullmatch(rf"[ \t>]*{re.escape(fence[0])}{{{len(fence)},}}\s*", line):
                fence = ""
        elif m := _FENCE.match(line):
            fence = m[1]
        elif _HEADING.match(line) and pieces[-1].strip():
            pieces.append("")
        pieces[-1] += line
    return pieces if text.strip() else []


# --- the official importer


@dataclass(frozen=True)
class _Server:
    known: dict  # in the names the official importer reads
    more: dict  # what it does not know, in the engine's names
    oauth: bool  # it has its own sign-in settings, which have no place in the engine
    unknown: bool  # it has other settings that are read nowhere here


_SERVER_FIELDS = {
    "command", "args", "env", "cwd", "workingDirectory", "url", "headers", "auth", "oauth", "enabled", "disabled", "timeout",
    "requestTimeoutMs", "connectTimeout", "connectionTimeoutMs", "tools", "toolFilter", "sampling", "transport", "type",
    "sslVerify", "clientCert", "clientKey", "supportsParallelToolCalls",
}
_SAMPLING_FIELDS = {"enabled", "model", "maxTokensCap", "max_tokens_cap", "timeout", "maxRpm", "max_rpm"}


def _server(server: dict) -> _Server:
    s = {k: v for k, v in server.items() if v is not None}
    tools = s.get("toolFilter", s.get("tools", {}))
    known = {
        "command": s.get("command"), "args": s.get("args"), "env": s.get("env"), "cwd": s.get("cwd", s.get("workingDirectory")),
        "url": s.get("url"), "headers": s.get("headers"), "auth": s.get("auth"),
        "timeout": _in_seconds(s, "requestTimeoutMs", "timeout"),
        "connectTimeout": _in_seconds(s, "connectionTimeoutMs", "connectTimeout"),
        "tools": {k: v for k, v in tools.items() if k in ("include", "exclude") and v}, "sampling": s.get("sampling"),
    }
    known = {k: v for k, v in known.items() if v}
    for k in ("env", "headers"):  # OpenClaw takes numbers there, the engine only text
        if isinstance(known.get(k), dict):
            known[k] = {n: json.dumps(v) if isinstance(v, (bool, int, float)) else v for n, v in known[k].items()}
    kinds = {"command": str, "url": str, "cwd": str, "args": list, "env": dict, "headers": dict, "tools": dict, "sampling": dict}
    if not (known.get("command") or known.get("url")) or any(not isinstance(v, kinds.get(k, object)) for k, v in known.items()):
        raise ValueError("not a server")
    if s.get("enabled") is False or s.get("disabled") is True:
        known["enabled"] = False
    more = {}
    if s.get("transport", s.get("type")) == "sse":
        more["transport"] = "sse"
    if s.get("sslVerify") is False:
        more["ssl_verify"] = False
    for theirs, ours in (("supportsParallelToolCalls", "supports_parallel_tool_calls"), ("clientCert", "client_cert"), ("clientKey", "client_key")):
        if s.get(theirs):
            more[ours] = s[theirs]
    unknown = [
        *(v for k, v in s.items() if k not in _SERVER_FIELDS),
        *(v for k, v in tools.items() if k not in ("include", "exclude")),
        *(v for k, v in known.get("sampling", {}).items() if k not in _SAMPLING_FIELDS),
    ]
    return _Server(known, more, bool(s.get("oauth")), any(v not in (None, "", [], {}) for v in unknown))


def _in_seconds(server: dict, ms: str, seconds: str) -> Any:
    if isinstance(server.get(ms), (int, float)):
        value = server[ms] / 1000
        return int(value) if value == int(value) else value
    return server.get(seconds)


def _convert(
    skills: list[tuple[Skill, bool]], servers: dict[str, _Server], work: Path, out: Path, problems: Problems
) -> tuple[dict[str, dict], list[dict[str, str]], set[str]]:
    """Runs the official importer on copies. Moves the skills to `out`; returns the MCP servers in the engine's form, what
    did not come along from the skills, and the servers that lost a setting."""
    source, target, home = (work / n for n in ("source", "target", "home"))
    for folder in (source / "workspace", target, home, out):
        folder.mkdir(parents=True)
    left_out = []
    for shared, folder in ((False, source / "workspace" / "skills"), (True, source / "skills")):
        chosen = [s for s, is_shared in skills if is_shared is shared]
        if chosen:
            left_out += stage_skills(chosen, folder, problems)
    links = _take_links(source)

    # It only sees words that stand for the values: so no secret reaches it, and its YAML cannot change any.
    values: dict[str, Any] = {}

    def stand_in(value: Any) -> str:
        values[f"v{len(values)}"] = value
        return f"v{len(values) - 1}"

    shapes = {f"s{i}": {k: {x: stand_in(y) for x, y in v.items()} if k in ("tools", "sampling") else v if k == "enabled" else stand_in(v)
                        for k, v in s.known.items()} for i, s in enumerate(servers.values())}
    write_json(source / "openclaw.json", {"mcp": {"servers": shapes}})

    if skills or servers:
        finished = False
        with contextlib.suppress(OSError, subprocess.SubprocessError):
            finished = subprocess.run(
                [sys.executable, "-I", "-B", "-X", "utf8", str(_SCRIPT), "--source", str(source), "--target", str(target),
                 "--include", _INCLUDE, "--execute", "--json"],
                stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=_SCRIPT_SECONDS,
                env={"HOME": str(home), "PATH": "/usr/bin:/bin", "TMPDIR": str(home)}, cwd=home, check=False,
            ).returncode == 0
        if not finished:  # what is missing is named below, but it may have stopped in the middle of anything
            for code in [*(["skills"] if skills else []), *(["config"] if servers else [])]:
                with problems.part(code):
                    raise ValueError("the official importer failed")

    gone = {x["skill"] for x in left_out if x["path"] == "SKILL.md"}
    for skill, shared in skills:
        if skill.id in gone:
            continue
        lost = ["SKILL.md"]
        with problems.part("skills"):
            os.rename(target / "skills" / "openclaw-imports" / skill.id, out / skill.id)
            given = source / ("skills" if shared else "workspace/skills") / skill.id
            damaged = _take_damaged(given, out / skill.id)
            if "SKILL.md" not in damaged:
                _put_links(out / skill.id, links.get(skill.id, []))
                lost = damaged
            if damaged:
                raise ValueError("not a whole copy")
        if "SKILL.md" in lost:  # it is none without that file
            shutil.rmtree(out / skill.id, ignore_errors=True)
            left_out = [x for x in left_out if x["skill"] != skill.id]
            lost = ["SKILL.md"]
        left_out += [{"skill": skill.id, "path": p} for p in lost]

    converted: dict[str, Any] = {}
    if servers:
        with problems.part("config"):
            converted = _dict(load_yaml(read_text(target / "config.yaml")).get("mcp_servers"))
    done, cut = {}, set()
    for i, (name, server) in enumerate(servers.items()):
        with problems.part("config"):
            done[name] = {**_filled(converted[f"s{i}"], values), **server.more}
            if not set(texts_in(shapes[f"s{i}"])) <= set(texts_in(converted[f"s{i}"])):
                cut.add(name)
    return done, sorted(left_out, key=lambda x: (x["skill"], x["path"])), cut


def _take_damaged(given: Path, copy: Path) -> list[str]:
    """The files and folders of `given` that `copy` does not have as they were. A file cut short is taken out."""
    lost = []
    for parent, dirs, files in os.walk(given):
        for name in (*dirs, *files):
            path = Path(parent, name)
            there = copy / path.relative_to(given)
            if name in dirs:
                whole = there.is_dir()
            else:
                whole = there.is_file() and filecmp.cmp(path, there, shallow=False)
            if not whole:
                lost.append(path.relative_to(given).as_posix())
                if name in files:
                    there.unlink(missing_ok=True)
        dirs[:] = [d for d in dirs if (copy / Path(parent, d).relative_to(given)).is_dir()]  # a missing one is named once
    return lost


def _filled(value: Any, values: dict[str, Any]) -> Any:
    if isinstance(value, dict):
        return {k: _filled(v, values) for k, v in value.items()}
    return values[value] if isinstance(value, str) else value


def _take_links(source: Path) -> dict[str, list[tuple[Path, str]]]:
    """Takes the links out of the copied skills: the official importer would follow each one, also round in a loop."""
    links: dict[str, list[tuple[Path, str]]] = {}
    for root in (source / "workspace" / "skills", source / "skills"):
        for folder in _folders(root):
            for parent, dirs, files in os.walk(folder):
                for name in (*dirs, *files):
                    path = Path(parent, name)
                    if stat.S_ISLNK(path.lstat().st_mode):
                        links.setdefault(folder.name, []).append((path.relative_to(folder), os.readlink(path)))
                        path.unlink()
            if not (folder / "SKILL.md").exists():
                (folder / "SKILL.md").touch()  # it was a link: without one the folder is no skill
    return links


def _put_links(skill: Path, links: list[tuple[Path, str]]) -> None:
    for path, to in links:
        (skill / path).unlink(missing_ok=True)
        (skill / path).symlink_to(to)
