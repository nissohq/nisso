"""The engine ``MemoryProvider`` for nisso_memory.

Multiplexing contract (agent/memory_provider.py): every load gets a NEW instance, everything is
bound from ``initialize(hermes_home=…)`` onto the instance, and nothing profile-specific lives at
module or class level. This is the only module (with extract.py) that imports the engine.
"""

from __future__ import annotations

import logging
import os
import threading
import time
from pathlib import Path
from typing import Any, Callable

from agent.memory_provider import MemoryProvider, RecallStatus, is_trivial_prompt

from . import calibration
from . import config as cfgmod
from . import digest as dg
from . import embedders as em
from . import guards
from . import extract as ex
from . import recall as rc
from . import search, share, tools
from .config import agent_id_for
from .store import Store, db_path, fts5_available

__all__ = ["NissoMemoryProvider", "agent_id_for"]

logger = logging.getLogger(__name__)

NAME = "nisso_memory"
SHUTDOWN_JOIN_SECONDS = 2.0
# How long prefetch waits for an API query embedding before answering lexical-only.
API_EMBED_BUDGET_SECONDS = 0.3
RECALL_SEARCH_LIMIT = 8
RECALL_LABEL = "Memory"  # generic: no product name in Python
PRE_COMPRESS_WAIT_SECONDS = 20.0
# Lazy daily jobs are checked at most this often per instance (claims make them once-only anyway).
DAILY_CHECK_SECONDS = 600
BUILTIN_KEYWORD = "builtin-memory"
# The memory's write tools: in a conversation that had the guest's own tools on offer they write nothing.
WRITE_TOOLS = frozenset({"memory_save", "memory_retract", "daily_log"})
GUEST_TOOLS_USED = ("this conversation used the guest's own tools, so nothing from it is saved to the shared memory "
                    "any more")


def _home_writable(home: Path) -> bool:
    try:
        home.mkdir(parents=True, exist_ok=True)
    except OSError:
        return False
    return os.access(home, os.W_OK | os.X_OK)



#: meta key holding the embedder identity of the last primary initialize (read by the app's view).
EMBEDDER_IDENTITY_META = "embedder_identity"

class NissoMemoryProvider(MemoryProvider):
    """Light SQLite memory: FTS5 + optional vectors, write guards, daily log, gated recall."""

    def __init__(self, *, now: Callable[[], int] | None = None, llm_call: Callable[..., str] | None = None,
                 embedder: Any = None, spawn: Callable[..., threading.Thread] | None = None,
                 local_dir: str | None = None, aux_runtime: Callable[[], tuple[str | None, str | None]] | None = None):
        # Test seams; the engine constructs the provider with no arguments.
        self._now = now or (lambda: int(time.time()))
        self._llm_call = llm_call
        self._embedder_override = embedder
        self._spawn_override = spawn
        self._local_dir_override = local_dir
        self._aux_runtime_override = aux_runtime
        self._store: Store | None = None
        self._cfg: cfgmod.Config | None = None
        self._home: Path | None = None
        self._tz = "UTC"
        self._agent_id = "default"
        self._read_only = False
        # In a share's profile: the guest's name, from the first moment; the share once its memory is open.
        self._guest: str | None = None
        self._share: share.ShareMemory | None = None
        self._session_id = ""
        self._ctx: tools.SimpleToolContext | None = None
        self._lock = threading.RLock()
        self._embedder: Any = None
        self._qvec_cache = rc.QueryVectorCache()
        self._last_recall_count = 0
        self._threads: list[threading.Thread] = []
        self._closing = threading.Event()
        self._extractor: ex.Extractor | None = None
        self._daily_checked_at: int | None = None
        self._embed_queue: em.EmbedQueue | None = None
        # The conversations known to have had the guest's own tools on offer, also those whose mark could not be written.
        self._guest_tools_sessions: set[str] = set()

    # -- identity -----------------------------------------------------------

    @property
    def name(self) -> str:
        return NAME

    def is_available(self) -> bool:
        return fts5_available()

    def unavailable_reason(self) -> str:
        if not fts5_available():
            return "This Python's sqlite3 has no FTS5 full-text search, which memory needs."
        return ""

    # -- lifecycle ----------------------------------------------------------

    def _spawn(self, target: Callable[..., Any], *, name: str, args: tuple = ()) -> threading.Thread:
        if self._spawn_override is not None:
            return self._spawn_override(target, name=name, args=args)
        try:
            from agent.memory_provider import spawn_context_thread  # noqa: PLC0415
        except ImportError:  # pragma: no cover - older engine
            return threading.Thread(target=target, args=args, name=name, daemon=True)
        return spawn_context_thread(target, name=name, args=args)

    def initialize(self, session_id: str, **kwargs) -> None:
        home = kwargs.get("hermes_home")
        if not home:
            raise ValueError("nisso_memory needs hermes_home")
        home = Path(home)
        if not home.is_absolute():
            raise ValueError("nisso_memory needs an absolute hermes_home")
        # The engine keeps a provider whose initialize raised: until its memory is open it is a guest's with none.
        if share.is_share(home):
            self._guest = share.NOBODY
        shared = share.load(home)
        if shared is not None:
            self._guest = shared.guest_name
        source = share.source_db(home, shared) if shared is not None and shared.mode != "own" else None
        if not _home_writable(home):
            raise RuntimeError(f"nisso_memory: {home} is not writable")
        # A guest in the source bot's memory keeps to that bot's settings, such as its content filter.
        cfg = cfgmod.load(home if source is None else shared.source_home)
        self._home = home
        self._cfg = cfg
        self._tz = cfgmod.resolve_tz(cfg)
        self._agent_id = agent_id_for(home, kwargs.get("agent_identity")) if source is None else shared.source_agent_id
        context = kwargs.get("agent_context") or "primary"
        # subagent, cron, flush (and anything unknown) only read: search and recall, no saves.
        self._read_only = context != "primary" or (shared is not None and shared.mode == "read")
        self._session_id = session_id or ""
        if source is not None:
            self._store = Store(source, now=self._now, tz=self._tz, author=shared.author, create=False,
                                read_only=self._read_only, db_id=shared.db_id)
        else:
            self._store = Store(db_path(home), now=self._now, tz=self._tz, author=shared.author if shared else None)
        self._share = shared
        self._embedder = self._embedder_override or em.select(
            cfg, aux_runtime=self._aux_runtime_override or em.default_aux_runtime,
            local_dir=self._local_dir_override or os.environ.get("NISSO_MEMORY_LOCAL_DIR") or None,
            meta_get=self._store.meta_get,
            meta_set=None if self._read_only or source is not None else self._store.meta_set)
        if source is not None and self._identity() != self._store.meta_get(EMBEDDER_IDENTITY_META):
            self._embedder = em.NoneEmbedder()  # its vectors and the source's do not compare
        if not self._read_only and source is None:
            # The app's read-only view counts pending rows against this (meta.embedder_identity, 'none' = FTS only).
            self._store.meta_set(EMBEDDER_IDENTITY_META, self._identity() or "none")
        if not self._read_only and self._identity() is not None:
            self._embed_queue = em.EmbedQueue(self._store, self._embedder, spawn=self._spawn_tracked)
        if self._identity() is not None:
            self._start(self._warm_vectors, name="nisso-memory-warm")
        if not self._read_only and source is None and em.pending_count(self._store, self._identity()) > 0:
            self._start(self._run_backfill, name="nisso-memory-backfill")
        self._ctx = tools.SimpleToolContext(
            store=self._store, agent_id=self._agent_id, read_only=self._read_only, now=self._now, tz=self._tz,
            strict_commands=cfg.strict_command_filter, embed_query=self._embed_query_for_tools,
            search_params=self._tool_search_params(), on_saved=None if self._read_only else self._on_saved)
        if not self._read_only:
            self._extractor = ex.Extractor(
                self._store, self._agent_id, cfg, call=self._while_allowed(self._llm_call or ex.default_call),
                now=self._now, spawn=self._spawn_tracked, strict_commands=cfg.strict_command_filter,
                on_saved=self._on_saved, tz=self._tz, guest=self._guest,
                blocked=self._guest_tools_used if self._share is not None and self._share.mode != "own" else None)

    # -- sharing --------------------------------------------------------------

    def _ended(self) -> bool:
        """Whether a share's rules no longer give it the memory this provider opened."""
        store = self._store
        if self._share is None or self._home is None:
            return False
        try:
            if share.load(self._home) != self._share or store is None or store.is_moved():
                return True
            if self._share.source_home is not None:
                share.source_db(self._home, self._share)
            return False
        except share.ShareMemoryError:
            return True

    def _while_allowed(self, call: Callable[..., str]) -> Callable[..., str]:
        """The extraction's model call, which finds nothing to save once the share ended."""
        def run(messages: list[dict]) -> str:
            if self._ended():
                return "[]"
            reply = call(messages)
            return "[]" if self._ended() else reply
        return run if self._share is not None else call

    # -- the guest's own tools -------------------------------------------------------------------

    def _guest_tools_matter(self) -> bool:
        """A share's memory that is not its own: the owner's bot and a share in `own` mode never read the mark."""
        return self._share is not None and self._share.mode != "own" and self._home is not None

    def _guest_tools_used(self, session_id: str) -> bool:
        """Whether the conversation had the guest's own tools on offer; then nothing more of it is saved. For good."""
        if not self._guest_tools_matter():
            return False
        if session_id in self._guest_tools_sessions:
            return True
        if share.guest_tools_used(self._home, session_id):
            self._guest_tools_sessions.add(session_id)
            return True
        return False

    def _mark_guest_tools(self, session_id: str) -> None:
        """Marks the conversation, in the file and here. Here it holds also when the file cannot be written."""
        self._guest_tools_sessions.add(session_id)
        if self._extractor is not None:
            self._extractor.discard(session_id)
        share.mark_guest_tools(self._home, session_id)

    def _guest_tools_offered(self) -> bool:
        """Whether a tool of the guest's server is registered for this bot's scope, as nisso_jail's guest_tools asks it.
        When the registry cannot say, it may be."""
        try:
            from tools.registry import registry  # noqa: PLC0415

            with registry._lock:
                return bool(registry._toolset_entries(share.GUEST_TOOLSET, str(self._home)))
        except Exception as e:  # noqa: BLE001
            logger.warning("nisso_memory: cannot tell whether the guest's tools are on offer: %s", type(e).__name__)
            return True

    @property
    def read_only(self) -> bool:
        return self._read_only

    @property
    def agent_id(self) -> str:
        return self._agent_id

    @property
    def store(self) -> Store | None:
        return self._store

    def system_prompt_block(self) -> str:
        if self._guest is None:
            return tools.SYSTEM_PROMPT_BLOCK
        blocks = [share.guest_prompt(self._guest)]
        if self._share is not None and not self._ended():
            if self._share.source_home is not None:
                blocks.append(share.about_owner(self._share.source_home))
            blocks.append(tools.SYSTEM_PROMPT_BLOCK)
        return "\n\n".join(b for b in blocks if b)

    def get_tool_schemas(self) -> list[dict[str, Any]]:
        return [dict(t) for t in tools.TOOL_SCHEMAS]

    def handle_tool_call(self, tool_name: str, args: dict[str, Any], **kwargs) -> str:
        if self._ctx is None:
            return tools._err("memory is not initialized")
        if self._ended():
            return tools._err("this memory is no longer shared")
        if tool_name in WRITE_TOOLS and self._guest_tools_used(kwargs.get("session_id") or self._session_id):
            return tools._err(GUEST_TOOLS_USED)
        return tools.handle(self._ctx, tool_name, args)

    def get_config_schema(self) -> list[dict[str, Any]]:
        d = cfgmod.Config()
        return [
            {"key": "embedder", "description": "Embeddings for semantic search", "default": d.embedder,
             "choices": list(cfgmod.EMBEDDERS), "type": "text"},
            {"key": "recall_mode", "description": "Automatic recall before each turn", "default": d.recall_mode,
             "choices": list(cfgmod.RECALL_MODES), "type": "text"},
            {"key": "extract_every_turns", "description": "Extract memories every N turns",
             "default": d.extract_every_turns, "type": "integer", "minimum": 1, "maximum": 100},
            {"key": "extract_idle_minutes", "description": "Extract after this many idle minutes",
             "default": d.extract_idle_minutes, "type": "integer", "minimum": 1, "maximum": 1440},
            {"key": "digest_hour", "description": "Local hour after which the daily digest is written",
             "default": d.digest_hour, "type": "integer", "minimum": 0, "maximum": 23},
            {"key": "strict_command_filter", "description": "Also refuse memories holding shell/eval commands",
             "default": d.strict_command_filter, "type": "boolean"},
        ]

    def save_config(self, values: dict[str, Any], hermes_home: str) -> None:
        cfgmod.save(hermes_home, values)

    def backup_paths(self) -> list[str]:
        return []

    # -- background threads -----------------------------------------------

    def _spawn_tracked(self, target: Callable[..., Any], *, name: str, args: tuple = ()) -> threading.Thread:
        """An unstarted thread under the caller's contextvars, remembered so shutdown can join it."""
        t = self._spawn(target, name=name, args=args)
        with self._lock:
            self._threads = [x for x in self._threads if x.is_alive()]
            self._threads.append(t)
        return t

    def _start(self, target: Callable[..., Any], *, name: str, args: tuple = ()) -> threading.Thread | None:
        if self._closing.is_set():
            return None
        t = self._spawn_tracked(target, name=name, args=args)
        t.start()
        return t

    def _warm_vectors(self) -> None:
        store, ident = self._store, self._identity()
        if store is None or ident is None:
            return
        try:
            search.warm_vector_cache(store, ident)
            emb = self._embedder
            if emb is not None and getattr(emb, "kind", None) == "local":
                # Load the ONNX session now, not on the first turn that needs a query vector.
                emb.embed(["warm"], "query")
        except Exception as e:  # noqa: BLE001 - only a warm-up
            logger.debug("nisso_memory vector warm-up failed: %s", type(e).__name__)

    def _run_backfill(self) -> None:
        store, emb = self._store, self._embedder
        if store is None or emb is None:
            return
        try:
            r = em.backfill(store, emb, stop=self._closing)
            if r["attempted"]:
                logger.info("nisso_memory backfill: %d embedded, %d failed of %d", r["embedded"], r["failed"],
                            r["attempted"])
        except Exception as e:  # noqa: BLE001
            logger.warning("nisso_memory backfill failed: %s", type(e).__name__)

    def _on_saved(self, memory_id: int, content: str) -> None:
        """After a committed save: queue the row's embedding (background, never blocks)."""
        q = self._embed_queue
        if q is not None and not self._closing.is_set():
            q.put(memory_id)

    # -- search parameters (calibration.json from Task 17) --------------------

    def _identity(self) -> str | None:
        e = self._embedder
        ident = getattr(e, "identity", None) if e is not None else None
        return ident if isinstance(ident, str) and ident and ident != "none" else None

    def _params(self) -> tuple[search.FloorParams, rc.Gate, float, float]:
        """Floor, gate and RRF weights for the current embedder identity (calibration.json).
        Uncalibrated: Marveen's floor, weights 1/1 and a lexical-only gate."""
        floor, gate, (w_fts, w_vec) = calibration.params_for(self._identity() or "none")
        return floor, gate, w_fts, w_vec

    def _tool_search_params(self) -> tools.SearchParams:
        floor, _gate, w_fts, w_vec = self._params()
        return tools.SearchParams(floor=floor, w_fts=w_fts, w_vec=w_vec)

    # -- query embeddings -----------------------------------------------------

    def _embed_now(self, query: str) -> bytes | None:
        e, ident = self._embedder, self._identity()
        if e is None or ident is None:
            return None
        cached = self._qvec_cache.get(ident, query)
        if cached is not None:
            return cached
        out = e.embed([query], "query")
        vec = out[0] if out else None
        self._qvec_cache.put(ident, query, vec)
        return vec if isinstance(vec, (bytes, bytearray)) else None

    def _embed_query_for_tools(self, query: str) -> tuple[bytes | None, str | None]:
        ident = self._identity()
        if ident is None:
            return None, None
        vec = self._embed_now(query)
        return (vec, ident) if vec is not None else (None, None)

    def _query_vector(self, query: str, *, wait: bool) -> bytes | None:
        """The query embedding for recall: cached → use it; local → compute now; api → compute on a
        thread and wait ``API_EMBED_BUDGET_SECONDS`` (``wait``: as long as it takes), else None and
        the recall is lexical-only (the thread still fills the cache for the next call)."""
        ident = self._identity()
        if ident is None:
            return None
        cached = self._qvec_cache.get(ident, query)
        if cached is not None:
            return cached
        kind = getattr(self._embedder, "kind", "api")
        try:
            if wait or kind == "local":
                return self._embed_now(query)
        except Exception as e:  # noqa: BLE001 - recall degrades to lexical
            logger.debug("nisso_memory query embedding failed: %s", type(e).__name__)
            return None
        box: dict[str, Any] = {}

        def run() -> None:
            try:
                box["v"] = self._embed_now(query)
            except Exception as e:  # noqa: BLE001
                logger.debug("nisso_memory query embedding failed: %s", type(e).__name__)

        t = self._start(run, name="nisso-memory-embed-query")
        if t is None:
            return None
        t.join(API_EMBED_BUDGET_SECONDS)
        return box.get("v")

    # -- auto-recall ----------------------------------------------------------

    def _recall_mode(self) -> str:
        return self._cfg.recall_mode if self._cfg is not None else "off"

    def _compute_recall(self, query: str, *, wait: bool) -> rc.Recalled:
        store = self._store
        mode = self._recall_mode()
        if store is None or mode == "off":
            return rc.Recalled(query, "", 0)
        floor, gate, w_fts, w_vec = self._params()
        qvec = self._query_vector(query, wait=wait) if gate.require_both else None
        ident = self._identity() if qvec is not None else None
        hits, trace = search.hybrid(store, self._agent_id, query, qvec, ident, limit=RECALL_SEARCH_LIMIT,
                                    w_fts=w_fts, w_vec=w_vec, floor=floor)
        chosen = rc.select_for_injection(hits, trace, gate, trace.fts_match == "strict", now=self._now())
        if not chosen:
            return rc.Recalled(query, "", 0)
        if mode == "nudge":
            return rc.Recalled(query, rc.fence(chosen, "nudge"), 0)
        text = rc.fence(chosen, "auto", tz=self._tz, max_chars=gate.max_chars)
        n = sum(1 for line in text.split("\n") if line.startswith("- [#"))
        return rc.Recalled(query, text, n, [h.row["id"] for h in chosen[:n]])

    def prefetch(self, query: str, *, session_id: str = "") -> str:
        """Computed live for this turn's query (FTS sync; the vector branch only when cheap, see
        _query_vector). 'recall' uses are recorded here, for the notes actually returned."""
        self._last_recall_count = 0
        if self._store is None or self._recall_mode() == "off" or is_trivial_prompt(query) or self._ended():
            return ""
        try:
            r = self._compute_recall(query, wait=False)
        except Exception as e:  # noqa: BLE001 - recall must never break a turn
            logger.warning("nisso_memory prefetch failed: %s", type(e).__name__)
            return ""
        if r.text and r.ids and not self._read_only:
            try:
                self._store.record_uses(r.ids, "recall", self._agent_id)
            except Exception as e:  # noqa: BLE001 - a use count is not worth failing recall
                logger.debug("nisso_memory recall use log failed: %s", type(e).__name__)
        self._last_recall_count = r.count
        return r.text

    def queue_prefetch(self, query: str, *, session_id: str = "") -> None:
        """Only the lazy idle-extraction check. Engine calls this with the FINISHED turn's query, so a
        recall computed here would be for a question already answered (no injection, phantom uses,
        an embedding call per turn); prefetch computes for the next query itself."""
        if self._extractor is not None:
            self._extractor.check_idle()

    def recall_status(self) -> RecallStatus | None:
        n = self._last_recall_count
        return RecallStatus(provider_label=RECALL_LABEL, count=n) if n > 0 else None

    # -- auto-retain ------------------------------------------------------------

    def sync_turn(self, user_content: str, assistant_content: str, *, session_id: str = "",
                  messages: list[dict[str, Any]] | None = None, **kwargs) -> None:
        """Buffer the turn; extraction (every N turns / after idle) runs on a background thread."""
        if self._extractor is None or self._closing.is_set():
            return
        session_id = session_id or self._session_id
        try:
            if self._guest_tools_used(session_id):
                self._extractor.discard(session_id)  # the turns before this one too
                return
            self._extractor.add_turn(user_content or "", assistant_content or "", session_id)
        except Exception as e:  # noqa: BLE001 - never break a turn
            logger.warning("nisso_memory sync_turn failed: %s", type(e).__name__)
        self._maybe_daily()

    # -- daily jobs -------------------------------------------------------------

    def _maybe_daily(self) -> threading.Thread | None:
        """Start the once-a-day jobs on a background thread, at most every DAILY_CHECK_SECONDS. A share leaves
        them to the source bot."""
        if self._guest is not None or self._read_only or self._store is None or self._cfg is None or self._closing.is_set():
            return None
        now = self._now()
        with self._lock:
            if self._daily_checked_at is not None and now - self._daily_checked_at < DAILY_CHECK_SECONDS:
                return None
            self._daily_checked_at = now
        return self._start(self._run_daily, name="nisso-memory-daily")

    def _run_daily(self) -> None:
        store, cfg = self._store, self._cfg
        if store is None or cfg is None:
            return
        call = self._llm_call or ex.make_default_call(dg.DIGEST_TASK)
        try:
            done = dg.run_daily(store, self._agent_id, self._now(), self._tz, cfg, call,
                                strict_commands=cfg.strict_command_filter)
            if done["digests"] or done["cooled"]:
                logger.info("nisso_memory daily jobs: %d digest(s), %d note(s) cooled", len(done["digests"]),
                            done["cooled"])
        except Exception as e:  # noqa: BLE001
            logger.warning("nisso_memory daily jobs failed: %s", type(e).__name__)

    # -- built-in MEMORY.md / USER.md mirror --------------------------------------

    def _mirrored_row(self, content: str | None) -> int | None:
        if not content or not content.strip() or self._store is None:
            return None
        rows = self._store.query(
            "SELECT id, keywords FROM memories WHERE agent_id = ? AND retracted_at IS NULL AND content = ?"
            " AND author IS NULL ORDER BY id DESC LIMIT 5", (self._agent_id, content.strip()))
        for r in rows:
            if BUILTIN_KEYWORD in [k.strip() for k in (r["keywords"] or "").split(",")]:
                return r["id"]
        return None

    def on_memory_write(self, action: str, target: str, content: str,
                        metadata: dict[str, Any] | None = None) -> None:
        """Mirror the engine's built-in memory tool: add → a warm row, replace → a new row superseding the
        mirrored old one (found by ``metadata["previous_content"]``), remove → retract it."""
        if self._guest is not None or self._read_only or self._store is None:  # a guest writes no MEMORY.md
            return
        meta = metadata if isinstance(metadata, dict) else {}
        previous = meta.get("previous_content")
        keywords = f"{BUILTIN_KEYWORD}, {target}" if isinstance(target, str) and target.strip() else BUILTIN_KEYWORD
        strict = self._cfg.strict_command_filter if self._cfg else False
        try:
            if action == "add":
                guards.save(self._store, self._agent_id, content, tier="warm", keywords=keywords, source="agent",
                            strict_commands=strict, on_saved=self._on_saved)
            elif action == "replace":
                old = self._mirrored_row(previous)
                guards.save(self._store, self._agent_id, content, tier="warm", keywords=keywords, source="agent",
                            supersedes=[old] if old else None, strict_commands=strict, on_saved=self._on_saved)
            elif action == "remove":
                old = self._mirrored_row(previous if isinstance(previous, str) else content)
                if old:
                    self._store.retract(old, self._agent_id)
        except Exception as e:  # noqa: BLE001 - the built-in write already succeeded
            logger.warning("nisso_memory built-in memory mirror failed: %s", type(e).__name__)

    def on_pre_compress(self, messages: list[dict[str, Any]], **kwargs) -> str:
        if self._extractor is None:
            return ""
        # A compression may bring the guest's tools in the middle of a turn, before nisso_jail sees them.
        if self._guest_tools_matter() and share.may_have_guest_server(self._home) and self._guest_tools_offered():
            try:
                self._mark_guest_tools(self._session_id)
            except Exception as e:  # noqa: BLE001 - marked here all the same: nothing of it is saved
                logger.warning("nisso_memory: cannot mark the conversation: %s", type(e).__name__)
        try:
            n = self._extractor.flush(wait=PRE_COMPRESS_WAIT_SECONDS)
        except Exception as e:  # noqa: BLE001
            logger.warning("nisso_memory pre-compress extraction failed: %s", type(e).__name__)
            return ""
        if not n:
            return ""
        return f"Long-term memory: saved {n} note{'s' if n != 1 else ''} from the conversation so far."

    def on_session_end(self, messages: list[dict[str, Any]]) -> None:
        self._maybe_daily()
        if self._extractor is not None:
            try:
                # Best effort: joined (bounded, SHUTDOWN_JOIN_SECONDS) in shutdown; on a CLI exit a slower
                # extraction is dropped with the closing store.
                self._extractor.flush(wait=None)
            except Exception as e:  # noqa: BLE001
                logger.warning("nisso_memory session-end extraction failed: %s", type(e).__name__)

    def on_session_switch(self, new_session_id: str, *, parent_session_id: str = "", reset: bool = False,
                          rewound: bool = False, **kwargs) -> None:
        # A compression or a branch goes on with what the old conversation had on offer; a new one does not.
        if parent_session_id and not reset and self._guest_tools_used(parent_session_id):
            try:
                self._mark_guest_tools(new_session_id)
            except Exception as e:  # noqa: BLE001 - marked here all the same
                logger.warning("nisso_memory: cannot carry the mark over: %s", type(e).__name__)
        if self._extractor is not None:
            self._extractor.rebind(new_session_id, reset, rewound)
        self._session_id = new_session_id

    # -- shutdown -------------------------------------------------------------

    def _join_threads(self, timeout: float) -> None:
        deadline = time.monotonic() + timeout
        with self._lock:
            threads = list(self._threads)
        for t in threads:
            if t is threading.current_thread():
                continue
            t.join(max(0.0, deadline - time.monotonic()))

    def shutdown(self) -> None:
        self._closing.set()
        if self._embed_queue is not None:
            self._embed_queue.stop.set()
        self._join_threads(SHUTDOWN_JOIN_SECONDS)
        with self._lock:
            store, self._store = self._store, None
            self._ctx = None
        if store is not None:
            store.close()
