"""The Nisso page reader as an engine web provider: extract only, no key, always available.

Pages are downloaded from this machine (reader.read); the engine's keyless free tier is asked only when that yields
too little. A share (or ``web.nisso_fetch.strict: true``) reads in strict mode: public addresses on ports 80 and 443
only, and at most budget's daily page count.
"""
from __future__ import annotations

import contextvars
import logging
import time
from concurrent.futures import ThreadPoolExecutor, wait
from pathlib import Path
from typing import Any, Callable

from plugins.web._common import BaseWebSearchProvider

from . import address, budget, reader

logger = logging.getLogger(__name__)

NAME = "nisso"
DISPLAY_NAME = "Nisso page reader"
BUDGET_REFUSAL = "This share has read its 200 pages for today."
SLOW_REFUSAL = "This page took too long to read. Try it again on its own, or open it with the browser tool."
# URLs of one call read at the same time: all of them (the tool takes at most 5), so a call is one round of reads.
PARALLEL_READS = 5
# The engine's web.extract_timeout default (tools/web_tools_extract.py), used only when the engine does not say.
_ENGINE_EXTRACT_TIMEOUT = 120.0
# The call returns this much before the engine's timeout (at most a quarter of it), keeping the pages it has.
_DEADLINE_MARGIN = 10.0


def _config() -> dict:
    try:
        from hermes_cli.config import load_config
        return load_config() or {}
    except Exception as exc:  # noqa: BLE001 - an unreadable config reads as the defaults
        logger.debug("page reader: config read failed: %s", exc)
        return {}


def _section(cfg: dict, key: str) -> dict:
    value = cfg.get(key)
    return value if isinstance(value, dict) else {}


def _home() -> Path:
    from hermes_constants import get_hermes_home
    return Path(get_hermes_home())


_JAIL_MODULES = ("plugins", "plugins.nisso_jail", "plugins.nisso_jail.rules")


def _is_share(home: Path) -> bool:
    """By the jail's own rule. A pack without the jail (the Linux core pack bundles none) has only the config flag,
    which the app writes into every share's profile. A jail that is there but does not import reads strictly."""
    try:
        from plugins.nisso_jail.rules import is_share
    except ModuleNotFoundError as e:
        return e.name not in _JAIL_MODULES
    except Exception:  # noqa: BLE001 - fail closed
        return True
    return is_share(home)


def _keyless(web: dict) -> Callable[[str], dict] | None:
    try:
        from plugins.web.keyless_mcp import extract_with_failover, keyless_enabled
    except ImportError:
        return None
    if web.get("keyless_fallback") is False or not keyless_enabled():
        return None
    return lambda url: extract_with_failover(NAME, [url])[0]


def _owner_ip_rule() -> Callable[[address.IP], bool] | None:
    """Owner mode judges each resolved address by the engine's own rules (utils/url_safety): cloud metadata and
    link-local addresses always blocked; every other address allowed when the engine allows private addresses
    (managed pin, HERMES_ALLOW_PRIVATE_URLS, security. or browser.allow_private_urls); otherwise public addresses
    and the blocks declared in security.fake_ip_ranges. None when the engine has no such rules (the reader then
    falls back to security.allow_private_urls alone). Never used in strict mode."""
    try:
        from utils import url_safety
        always_blocked = url_safety._is_always_blocked_ip
        declared_fake = url_safety._is_declared_fake_ip
        allow_private = bool(url_safety._global_allow_private_urls())
    except Exception as exc:  # noqa: BLE001 - an engine without these rules
        logger.debug("page reader: engine address rules unavailable: %s", exc)
        return None
    # The reads run on worker threads; the engine reads its policy from the turn's (profile) context.
    ctx = contextvars.copy_context()

    def ok(ip: address.IP) -> bool:
        try:
            if ctx.copy().run(always_blocked, ip):
                return False
            return allow_private or address.is_public(ip) or bool(ctx.copy().run(declared_fake, ip))
        except Exception:  # noqa: BLE001 - fail closed
            return False

    return ok


def _deadline_seconds() -> float | None:
    """How long one extract() call may take: a little under the engine's web.extract_timeout, read the way the engine
    reads it. Past that the engine replaces every entry, finished pages included, with its own timeout error. None
    when the engine has no timeout (0 or less)."""
    try:
        from tools.web_tools_extract import _extract_timeout_seconds
        timeout = float(_extract_timeout_seconds())
    except Exception as exc:  # noqa: BLE001 - an engine without the setting
        logger.debug("page reader: extract timeout unavailable: %s", exc)
        timeout = _ENGINE_EXTRACT_TIMEOUT
    if timeout <= 0:
        return None
    return timeout - min(_DEADLINE_MARGIN, timeout / 4)


class NissoPageReader(BaseWebSearchProvider):
    NAME = NAME
    DISPLAY_NAME = DISPLAY_NAME
    EXTRACT = True
    KEYLESS = False

    def is_available(self) -> bool:
        return True

    def supports_search(self) -> bool:
        return False

    def extract(self, urls: list[str], **kwargs: Any) -> list[dict]:
        cfg = _config()
        web = _section(cfg, "web")
        home = _home()
        strict = _section(web, "nisso_fetch").get("strict") is True or _is_share(home)
        allow_private = not strict and _section(cfg, "security").get("allow_private_urls") is True
        keyless = _keyless(web)
        ip_ok = None if strict else _owner_ip_rule()

        def one(url: str) -> dict:
            if strict:
                try:
                    allowed = budget.take(home)
                except OSError:  # fail closed: a count that cannot be kept is a used-up count
                    allowed = False
                if not allowed:
                    return {"url": url, "title": "", "content": "", "error": BUDGET_REFUSAL}
            entry = reader.read(url, strict=strict, allow_private=allow_private, keyless=keyless, ip_ok=ip_ok)
            note = (entry.get("metadata") or {}).get("note")
            if note and not entry.get("error"):  # the engine passes only url/title/content/error to the bot
                entry = {**entry, "content": f"{entry['content']}\n\n{note}"}
            return entry

        if not urls:
            return []
        deadline = _deadline_seconds()
        ends = None if deadline is None else time.monotonic() + deadline
        # Each read runs in the caller's context (a profile-scoped turn binds its home there).
        pool = ThreadPoolExecutor(max_workers=min(PARALLEL_READS, len(urls)), thread_name_prefix="nisso-page-reader")
        try:
            futures = [pool.submit(contextvars.copy_context().run, one, u) for u in urls]
            wait(futures, timeout=None if ends is None else max(0.0, ends - time.monotonic()))
        finally:
            pool.shutdown(wait=False, cancel_futures=True)  # a read still running ends on its own clock
        return [f.result() if f.done() and not f.cancelled() else
                {"url": u, "title": "", "content": "", "error": SLOW_REFUSAL}
                for u, f in zip(urls, futures)]
