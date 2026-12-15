"""A share's bot with Hindsight memory: the source bot's bank, under the share's rules and nothing else.

The vendored Hindsight plugin calls this on its provider (scripts/engine/pack_helpers.py, HINDSIGHT_PATCHES): once its
settings are read, and before every read and write of a bank. Standalone: imports nothing from the engine or the plugin,
it only sets the provider's own attributes. Anything doubtful leaves the share's bot with no memory, never another bank.
"""

from __future__ import annotations

import logging
import uuid
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Iterable

from . import share

logger = logging.getLogger(__name__)

# Set on the provider by enforce(): None for an owner's bot.
ATTR = "_nisso_share"


@dataclass(frozen=True)
class Bound:
    home: Path
    guest: str
    # None: the share's memory could not be opened safely, so it has none.
    rules: share.ShareMemory | None
    bank: str | None


def _bound(p: Any) -> Bound | None:
    return getattr(p, ATTR, None)


def _no_other_source(p: Any) -> None:
    """Every setting that could name another bank, read another bank's tags or write pages and models."""
    p._bank_id_template = ""
    p._mirror_to_own_bank = False
    p._additional_bank_ids = []
    p._recall_additional_bank_ids = []
    p._recall_tags = p._recall_exclude_tags = p._reflect_tags = None
    p._page_tools = p._page_create_tool = False
    p._session_context_refs = []
    p._mirror_builtin_memory = False


def enforce(p: Any, home: str | Path) -> bool:
    """Binds a share's bot to the bank its rules give it. False: the share gets no memory, the plugin must not use one.
    An owner's bot is left as it is (True)."""
    home = Path(home)
    setattr(p, ATTR, None)
    if not share.is_share(home):
        return True
    _no_other_source(p)
    guest = share.NOBODY
    try:
        rules = share.load(home)
        if rules is None:  # pragma: no cover - load() answers None only for an owner's bot
            raise share.ShareMemoryError("no rules")
        guest = rules.guest_name
        if getattr(p, "_mode", None) != "local_external":
            raise share.ShareMemoryError("not the built-in Hindsight")
        if rules.mode == "own":
            bank = f"{home.name}-default"
        else:
            bank, p._api_url = share.source_bank(home, rules)
    except (share.ShareMemoryError, OSError, ValueError) as e:
        logger.warning("Hindsight: this shared bot gets no memory: %s", e)
        setattr(p, ATTR, Bound(home, guest, None, None))
        p._mode = "disabled"
        p._auto_retain = p._auto_recall = False
        p._writes_disabled = True
        p._write_bank_ids = []
        return False
    p._bank_id = p._static_bank_id = bank
    p._bank_source = "share rules"
    p._write_bank_ids = [bank]
    p._retain_tags = [rules.author]
    p._tags = [rules.author]
    p._retain_user_prefix = guest
    p._retain_context = f"A conversation with {guest}, a guest, who is not the owner"
    if rules.mode == "read":
        p._writes_disabled = True
        p._auto_retain = False
    setattr(p, ATTR, Bound(home, guest, rules, bank))
    return True


def _still(b: Bound) -> bool:
    """Whether the rules still give the share the memory it was bound to."""
    if b.rules is None:
        return False
    try:
        if share.load(b.home) != b.rules:
            return False
        return b.rules.mode == "own" or share.source_bank(b.home, b.rules)[0] == b.bank
    except (share.ShareMemoryError, OSError, ValueError):
        return False


def _marks_matter(b: Bound | None) -> bool:
    """The guest's own tools keep a conversation out of a bank only when that bank is not the share's own."""
    return b is not None and b.rules is not None and b.rules.mode != "own"


def _mark(p: Any, b: Bound, session_id: str) -> None:
    """Marks the conversation, in the file and here. Here it holds also when the file cannot be written."""
    marked = getattr(p, "_nisso_marked", None)
    if marked is None:
        marked = set()
        p._nisso_marked = marked
    marked.add(session_id)
    try:
        share.mark_guest_tools(b.home, session_id)
    except Exception as e:  # noqa: BLE001 - marked here all the same: nothing of it is saved
        logger.warning("Hindsight: cannot mark the conversation: %s", type(e).__name__)


def _used(p: Any, b: Bound, session_id: str) -> bool:
    return session_id in (getattr(p, "_nisso_marked", None) or ()) or share.guest_tools_used(b.home, session_id)


def _guest_tools_offered(home: Path) -> bool:
    """Whether a tool of the guest's server is registered for this bot, as nisso_memory's provider asks it. When the
    registry cannot say, it may be."""
    try:
        from tools.registry import registry  # noqa: PLC0415 - the engine's

        with registry._lock:
            return bool(registry._toolset_entries(share.GUEST_TOOLSET, str(home)))
    except Exception:  # noqa: BLE001
        return True


def session_switched(p: Any, new_id: str, parent_id: str, reset: bool) -> None:
    """A compression or a branch goes on with what the old conversation had on offer; a new one does not."""
    b = _bound(p)
    if _marks_matter(b) and new_id and parent_id and not reset and _used(p, b, parent_id):
        _mark(p, b, new_id)


def before_compress(p: Any) -> None:
    """A compression may bring the guest's tools in the middle of a turn, before nisso_jail sees them."""
    b = _bound(p)
    session = str(getattr(p, "_session_id", "") or "")
    if _marks_matter(b) and session and share.may_have_guest_server(b.home) and _guest_tools_offered(b.home):
        _mark(p, b, session)


# The plugin's tools that read or write pages: a share has none of them.
_PAGE_TOOLS = frozenset({"hindsight_search_pages", "hindsight_read_page", "hindsight_list_pages", "hindsight_create_page"})


def may_call(p: Any, tool: str) -> bool:
    b = _bound(p)
    return b is None or (tool not in _PAGE_TOOLS and _still(b))


def tool_document(p: Any) -> str | None:
    """A document for what the retain tool keeps in a share, so that the owner can see it and take it back."""
    if _bound(p) is None:
        return None
    return f"{getattr(p, '_session_id', '') or 'session'}-tool-{uuid.uuid4().hex[:12]}"


def may_read(p: Any) -> bool:
    b = _bound(p)
    return b is None or _still(b)


def may_write(p: Any, bank_ids: Iterable[str]) -> bool:
    """A share writes only to its own bound bank, never in `read`, and nothing from a conversation that had the guest's
    own tools on offer while the bank is not its own."""
    b = _bound(p)
    if b is None:
        return True
    if not _still(b) or b.rules.mode == "read" or set(bank_ids) - {b.bank}:
        return False
    return b.rules.mode == "own" or not _used(p, b, str(getattr(p, "_session_id", "") or ""))


def prompt(p: Any, block: str) -> str:
    """The plugin's prompt block, after who the guest is and what the source bot knows about its owner."""
    b = _bound(p)
    if b is None:
        return block
    parts = [share.guest_prompt(b.guest)]
    if _still(b):
        if b.rules.mode != "own" and b.rules.source_home is not None:
            parts.append(share.about_owner(b.rules.source_home))
        parts.append(block)
    return "\n\n".join(x for x in parts if x)
