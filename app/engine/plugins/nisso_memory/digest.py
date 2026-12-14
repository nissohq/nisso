"""Once-a-day jobs, run lazily from hooks (no timers): the daily-log digest and hot→cold cooling.

Several processes (serve, gateway, CLI) may load the provider for the same home; each job claims a
``meta`` row first (``INSERT OR IGNORE``), so exactly one process runs it. A digest that fails
releases its claim, so a later hook retries.

Standalone: imports nothing from the engine (the LLM call is injected).
"""

from __future__ import annotations

import logging
from datetime import datetime, timedelta
from typing import Callable
from zoneinfo import ZoneInfo

from . import guards
from .prompts import DIGEST_PROMPT, DIGEST_SYSTEM
from .sync import daily_jobs_off

logger = logging.getLogger(__name__)

DIGEST_TASK = "nisso_memory_digest"
MIN_ENTRIES = 2
CATCH_UP_DAYS = 7
COOL_AFTER_SECONDS = 7 * 86400
ENTRY_CHARS = 300
MAX_ENTRIES = 80
MAX_DIGEST_CHARS = 3000


def _local(now: int, tz: str) -> datetime:
    return datetime.fromtimestamp(now, ZoneInfo(tz))


def _entries(store, agent_id: str, day: str) -> list:
    """The owner's side's entries: no guest decides what the owner's digest says, or whether there is one."""
    return [r for r in store.daily_log(agent_id, day) if r["kind"] == "entry" and r["author"] is None]


def _has_digest(store, agent_id: str, day: str) -> bool:
    return bool(store.query("SELECT 1 FROM daily_logs WHERE agent_id = ? AND date = ? AND kind = 'digest' LIMIT 1",
                            (agent_id, day)))


def due_days(store, agent_id: str, now: int, tz: str, digest_hour: int) -> list[str]:
    """Days that need a digest, oldest first: today once the local hour reaches ``digest_hour``, plus
    missed days up to ``CATCH_UP_DAYS`` back. A day qualifies with ≥ ``MIN_ENTRIES`` entries and no
    digest yet."""
    local = _local(now, tz)
    today = local.date()
    days = [(today - timedelta(days=k)).isoformat() for k in range(CATCH_UP_DAYS, 0, -1)]
    if local.hour >= digest_hour:
        days.append(today.isoformat())
    return [d for d in days if len(_entries(store, agent_id, d)) >= MIN_ENTRIES and not _has_digest(store, agent_id, d)]


def build_digest_messages(day: str, entries: list) -> list[dict]:
    lines = []
    for r in entries[:MAX_ENTRIES]:
        text = " ".join((r["content"] or "").split())[:ENTRY_CHARS]
        text = text.replace("<", "&lt;")  # no way to close the fence from inside an entry
        lines.append(f"- {text}")
    return [{"role": "system", "content": DIGEST_SYSTEM},
            {"role": "user", "content": DIGEST_PROMPT.format(date=day, entries="\n".join(lines))}]


def run_daily(store, agent_id: str, now: int, tz: str, cfg, call: Callable[[list[dict]], str], *,
              strict_commands: bool = False) -> dict:
    """Run the due digests and today's cooling, each under its claim. Returns what was done."""
    out: dict = {"digests": [], "cooled": 0}
    if daily_jobs_off(store, now):
        return out  # the VPS runs them (spec 2026-12-12 §7.2)
    for day in due_days(store, agent_id, now, tz, cfg.digest_hour):
        key = f"digest:{agent_id}:{day}"
        if not store.claim(key):
            continue
        # Entries the content filter flags stay in the diary but never reach a model.
        entries = [r for r in _entries(store, agent_id, day) if not guards.suspicious(r["content"], strict_commands)]
        if len(entries) < MIN_ENTRIES:
            continue  # claimed: the day has nothing digestible, do not ask again
        try:
            text = (call(build_digest_messages(day, entries)) or "").strip()
        except Exception as e:  # noqa: BLE001 - release the claim, a later hook retries
            logger.warning("nisso_memory digest for %s failed: %s", day, type(e).__name__)
            store.release(key)
            continue
        if not text:
            store.release(key)
            continue
        if guards.suspicious(text, strict_commands):
            logger.warning("nisso_memory digest for %s refused by the content filter", day)
            continue
        store.add_daily_log(agent_id, text[:MAX_DIGEST_CHARS], date=day, kind="digest")
        out["digests"].append(day)
    today = _local(now, tz).date().isoformat()
    if store.claim(f"cool:{agent_id}:{today}"):
        old = store.query("SELECT id FROM memories WHERE agent_id = ? AND tier = 'hot' AND retracted_at IS NULL"
                          " AND created_at < ?", (agent_id, now - COOL_AFTER_SECONDS))
        for r in old:
            if store.update(r["id"], tier="cold"):
                out["cooled"] += 1
    return out
