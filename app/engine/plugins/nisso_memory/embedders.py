"""Pluggable embedders (``api | local | none``), the automatic choice between them, and the
background embedding queue.

- ``api``: an OpenAI-compatible ``POST {base}/embeddings`` on the auxiliary client's endpoint,
  when that endpoint is OpenAI (text-embedding-3-small @512) or OpenRouter (baai/bge-m3, falling
  back to openai/text-embedding-3-small @512 when bge-m3 is refused).
- ``local``: multilingual-e5-small int8 ONNX from the memory-local pack (see LocalE5Embedder).
- ``none``: FTS only.

Each stored vector records its embedder ``identity``; rows of another identity are never scored.
Standalone: imports nothing from the engine (the aux runtime is injected). The API key is never logged.
"""

from __future__ import annotations

import json
import logging
import sys
import threading
import urllib.error
import urllib.request
from collections import deque
from pathlib import Path
from typing import Any, Callable, Literal, Protocol
from urllib.parse import urlparse

from . import vectors

logger = logging.getLogger(__name__)

Kind = Literal["query", "passage"]

OPENAI_MODEL = "text-embedding-3-small"
OPENAI_DIMS = 512
OPENROUTER_MODEL = "baai/bge-m3"
OPENROUTER_DIMS = 1024
OPENROUTER_FALLBACK_MODEL = "openai/text-embedding-3-small"
OPENROUTER_META_KEY = "embedder:openrouter:model"
LOCAL_IDENTITY = "local:multilingual-e5-small-int8@384"
EMBED_TASK = "nisso_memory_embed"
BATCH = 32


class Embedder(Protocol):
    identity: str
    kind: str  # api | local | none

    def embed(self, texts: list[str], kind: Kind) -> list[bytes] | None: ...


class EmbedderError(Exception):
    """An embedding call failed. ``status`` is the HTTP status (None for a network error or timeout);
    ``model_error`` marks an answer saying the model is unknown or unavailable."""

    def __init__(self, message: str, status: int | None = None, model_error: bool = False):
        super().__init__(message)
        self.status, self.model_error = status, model_error


def passage_text(content: str, keywords: str | None) -> str:
    """What a row is embedded from: content plus keywords (Marveen: ``content + ' ' + keywords``)."""
    return f"{content} {keywords}" if keywords else content


class NoneEmbedder:
    identity = "none"
    kind = "none"

    def embed(self, texts: list[str], kind: Kind) -> list[bytes] | None:
        return None


class ApiEmbedder:
    """OpenAI-compatible embeddings endpoint. ``dimensions`` is sent when set (OpenAI's shortening)."""

    kind = "api"

    def __init__(self, base_url: str, api_key: str, model: str, dimensions: int | None = None, *,
                 timeout: float = 10, provider: str = "openai", native_dims: int | None = None):
        self.base_url = base_url.rstrip("/")
        self._api_key = api_key
        self.model, self.dimensions, self.timeout = model, dimensions, timeout
        self.identity = f"{provider}:{model}@{dimensions or native_dims or 0}"

    def __repr__(self) -> str:  # never show the key
        return f"ApiEmbedder({self.identity!r}, {self.base_url!r})"

    def embed(self, texts: list[str], kind: Kind) -> list[bytes] | None:
        if not texts:
            return []
        body: dict[str, Any] = {"model": self.model, "input": list(texts), "encoding_format": "float"}
        if self.dimensions:
            body["dimensions"] = self.dimensions
        req = urllib.request.Request(
            f"{self.base_url}/embeddings", data=json.dumps(body).encode("utf-8"), method="POST",
            headers={"Content-Type": "application/json", "Authorization": f"Bearer {self._api_key}"})
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as resp:  # noqa: S310 - https/loopback only
                payload = json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as e:
            detail = ""
            try:
                detail = e.read(2000).decode("utf-8", "replace").lower()
            except Exception:  # noqa: BLE001
                pass
            model_error = e.code == 404 or ("model" in detail and e.code in (400, 422))
            raise EmbedderError(f"embeddings HTTP {e.code}", status=e.code, model_error=model_error) from None
        except (urllib.error.URLError, TimeoutError, OSError) as e:
            raise EmbedderError(f"embeddings request failed: {type(e).__name__}") from None
        except ValueError:
            raise EmbedderError("embeddings answer is not JSON") from None
        data = payload.get("data") if isinstance(payload, dict) else None
        if not isinstance(data, list) or len(data) != len(texts):
            err = payload.get("error") if isinstance(payload, dict) else None
            msg = str(err.get("message", "")) if isinstance(err, dict) else ""
            raise EmbedderError("embeddings answer has no data", model_error="model" in msg.lower())
        try:
            ordered = sorted(data, key=lambda d: d.get("index", 0))
            return [vectors.pack(d["embedding"]) for d in ordered]
        except (KeyError, TypeError, ValueError):
            raise EmbedderError("embeddings answer is malformed") from None


class OpenRouterEmbedder:
    """bge-m3 first; on a 404 or a model error, openai/text-embedding-3-small @512 from then on. The
    choice is persisted (``persist``) so a restart does not retry bge-m3 and re-embed everything."""

    kind = "api"

    def __init__(self, base_url: str, api_key: str, *, timeout: float = 10, use_fallback: bool = False,
                 persist: Callable[[str], None] | None = None):
        self._primary = ApiEmbedder(base_url, api_key, OPENROUTER_MODEL, None, timeout=timeout,
                                    provider="openrouter", native_dims=OPENROUTER_DIMS)
        self._fallback = ApiEmbedder(base_url, api_key, OPENROUTER_FALLBACK_MODEL, OPENAI_DIMS, timeout=timeout,
                                     provider="openrouter")
        self._use_fallback = use_fallback
        self._persist = persist
        self._lock = threading.Lock()

    def __repr__(self) -> str:
        return f"OpenRouterEmbedder({self.identity!r})"

    @property
    def current(self) -> ApiEmbedder:
        return self._fallback if self._use_fallback else self._primary

    @property
    def identity(self) -> str:
        return self.current.identity

    def embed(self, texts: list[str], kind: Kind) -> list[bytes] | None:
        cur = self.current
        try:
            return cur.embed(texts, kind)
        except EmbedderError as e:
            if cur is self._fallback or not (e.status == 404 or e.model_error):
                raise
            with self._lock:
                if not self._use_fallback:
                    logger.warning("nisso_memory: %s refused (%s); using %s", OPENROUTER_MODEL, e,
                                   OPENROUTER_FALLBACK_MODEL)
                    self._use_fallback = True
                    if self._persist is not None:
                        try:
                            self._persist(OPENROUTER_FALLBACK_MODEL)
                        except Exception:  # noqa: BLE001
                            pass
            return self._fallback.embed(texts, kind)


# -- local -------------------------------------------------------------------


def local_dir_valid(local_dir: str | None) -> bool:
    if not local_dir:
        return False
    d = Path(local_dir)
    return (d / "model" / "model_int8.onnx").is_file() and (d / "model" / "tokenizer.json").is_file()


class LocalE5Embedder:
    """multilingual-e5-small int8 ONNX from the memory-local pack:
    ``<local_dir>/site`` (onnxruntime + tokenizers for the core's CPython) and
    ``<local_dir>/model/{model_int8.onnx,tokenizer.json}``. The session is created on the first
    embed, so selecting it costs nothing. e5 wants ``query: `` / ``passage: `` prefixes; the output is
    mean-pooled over the attention mask and L2-normalised."""

    kind = "local"
    identity = LOCAL_IDENTITY
    MAX_LEN = 512
    CHUNK = 16
    THREADS = 2

    def __init__(self, local_dir: str, *, session: Any = None, tokenizer: Any = None):
        self.local_dir = Path(local_dir)
        self._session, self._tokenizer = session, tokenizer  # test seams
        self._lock = threading.Lock()

    def _load(self) -> None:
        with self._lock:
            if self._session is not None and self._tokenizer is not None:
                return
            site = self.local_dir / "site"
            if site.is_dir() and str(site) not in sys.path:
                sys.path.append(str(site))  # appended: never shadows the core's own packages
            import onnxruntime as ort  # noqa: PLC0415 - memory-local pack only
            from tokenizers import Tokenizer  # noqa: PLC0415

            model = self.local_dir / "model"
            if self._session is None:
                opts = ort.SessionOptions()
                opts.intra_op_num_threads = self.THREADS
                opts.inter_op_num_threads = 1
                self._session = ort.InferenceSession(str(model / "model_int8.onnx"), opts,
                                                     providers=["CPUExecutionProvider"])
            if self._tokenizer is None:
                tok = Tokenizer.from_file(str(model / "tokenizer.json"))
                tok.enable_truncation(max_length=self.MAX_LEN)
                pad = tok.token_to_id("<pad>")
                tok.enable_padding(pad_id=1 if pad is None else pad, pad_token="<pad>")
                self._tokenizer = tok

    def embed(self, texts: list[str], kind: Kind) -> list[bytes] | None:
        if not texts:
            return []
        try:
            import numpy as np  # noqa: PLC0415
        except ImportError:
            raise EmbedderError("the local embedder needs numpy") from None
        try:
            self._load()
        except ImportError as e:
            raise EmbedderError(f"memory-local pack unusable: {type(e).__name__}") from None
        prefix = "query: " if kind == "query" else "passage: "
        out: list[bytes] = []
        names = {i.name for i in self._session.get_inputs()}
        for start in range(0, len(texts), self.CHUNK):
            enc = self._tokenizer.encode_batch([prefix + (t or "") for t in texts[start:start + self.CHUNK]])
            width = max(len(e.ids) for e in enc)
            ids = np.zeros((len(enc), width), dtype=np.int64)
            mask = np.zeros((len(enc), width), dtype=np.int64)
            for r, e in enumerate(enc):
                ids[r, :len(e.ids)] = e.ids
                mask[r, :len(e.attention_mask)] = e.attention_mask
            feeds = {"input_ids": ids, "attention_mask": mask}
            if "token_type_ids" in names:
                feeds["token_type_ids"] = np.zeros_like(ids)
            hidden = np.asarray(self._session.run(None, feeds)[0], dtype=np.float32)  # (B, T, H)
            m = mask[..., None].astype(np.float32)
            pooled = (hidden * m).sum(axis=1) / np.clip(m.sum(axis=1), 1e-9, None)
            for vec in pooled:
                out.append(vectors.pack(vec.tolist()))
        return out


def make_local(local_dir: str) -> Embedder | None:
    return LocalE5Embedder(local_dir)


# -- selection ----------------------------------------------------------------


def _host(base_url: str | None) -> str:
    try:
        return (urlparse(base_url or "").hostname or "").lower()
    except ValueError:
        return ""


def api_for(base_url: str | None, api_key: str | None, *, meta_get: Callable[[str], str | None] | None = None,
            meta_set: Callable[[str, str], None] | None = None) -> Embedder | None:
    """The API embedder for an aux endpoint, or None when it is neither OpenAI nor OpenRouter (or has no key)."""
    if not base_url or not api_key:
        return None
    host = _host(base_url)
    if host == "api.openai.com":
        return ApiEmbedder(base_url, api_key, OPENAI_MODEL, OPENAI_DIMS, provider="openai")
    if host == "openrouter.ai" or host.endswith(".openrouter.ai"):
        stored = meta_get(OPENROUTER_META_KEY) if meta_get else None
        persist = (lambda m: meta_set(OPENROUTER_META_KEY, m)) if meta_set else None
        return OpenRouterEmbedder(base_url, api_key, use_fallback=stored == OPENROUTER_FALLBACK_MODEL,
                                  persist=persist)
    return None


def select(cfg, *, aux_runtime: Callable[[], tuple[str | None, str | None]] | None, local_dir: str | None,
           meta_get: Callable[[str], str | None] | None = None,
           meta_set: Callable[[str, str], None] | None = None) -> Embedder:
    """``cfg.embedder``: ``none`` → NoneEmbedder; ``api`` → the API embedder or none (only when set
    explicitly); ``local`` → the local one or none; ``auto`` → the local one when the memory-local pack
    is present, else none. ``auto`` never calls an embeddings API: the memory runs on the user's
    current subscription, with no extra metered API use (owner decision, 2026-12-11)."""
    choice = getattr(cfg, "embedder", "auto")
    if choice == "none":
        return NoneEmbedder()
    if choice == "api" and aux_runtime is not None:
        try:
            base_url, api_key = aux_runtime()
        except Exception as e:  # noqa: BLE001 - no aux client: not an API embedder
            logger.debug("nisso_memory: aux runtime unavailable (%s)", type(e).__name__)
            base_url, api_key = None, None
        api = api_for(base_url, api_key, meta_get=meta_get, meta_set=meta_set)
        if api is not None:
            return api
        logger.info("nisso_memory: embedder 'api' needs an OpenAI or OpenRouter aux endpoint; FTS only")
        return NoneEmbedder()
    if choice in ("auto", "local"):
        if local_dir_valid(local_dir):
            try:
                emb = make_local(local_dir)  # type: ignore[arg-type]
                if emb is not None:
                    return emb
            except Exception as e:  # noqa: BLE001
                logger.warning("nisso_memory: local embedder unavailable (%s); FTS only", type(e).__name__)
        elif choice == "local":
            logger.info("nisso_memory: the memory-local pack is not installed; FTS only")
    return NoneEmbedder()


def default_aux_runtime() -> tuple[str | None, str | None]:
    """The auxiliary client's endpoint and key (lazy engine import). Never logs the key."""
    from agent.auxiliary_client import get_text_auxiliary_client  # noqa: PLC0415

    client, _model = get_text_auxiliary_client(EMBED_TASK)
    if client is None:
        return None, None
    return str(getattr(client, "base_url", "") or "") or None, getattr(client, "api_key", None) or None


# -- background embedding -----------------------------------------------------------


class EmbedQueue:
    """Embeds saved rows off the turn: ``put`` is O(1); one worker thread at a time drains the queue
    in batches of 32 and writes through ``store.set_embedding`` (race guard on content and keywords).
    A failed batch is dropped: its rows stay pending for the backfill."""

    def __init__(self, store, embedder: Embedder, *, spawn: Callable[..., threading.Thread] | None = None,
                 batch: int = BATCH):
        self.store, self.embedder, self.batch = store, embedder, batch
        self._spawn = spawn or (lambda target, *, name, args=(): threading.Thread(target=target, name=name,
                                                                                  args=args, daemon=True))
        self._lock = threading.Lock()
        self._ids: deque[int] = deque()
        self._worker: threading.Thread | None = None
        self.stop = threading.Event()
        self.embedded = 0
        self.failed = 0

    def put(self, memory_id: int) -> None:
        if self.stop.is_set():
            return
        with self._lock:
            self._ids.append(int(memory_id))
            if self._worker is not None and self._worker.is_alive():
                return
            self._worker = self._spawn(self._drain, name="nisso-memory-embed")
            worker = self._worker
        worker.start()

    def join(self, timeout: float | None = None) -> None:
        w = self._worker
        if w is not None and w is not threading.current_thread():
            w.join(timeout)

    def _next_batch(self) -> list[int]:
        with self._lock:
            out = []
            while self._ids and len(out) < self.batch:
                out.append(self._ids.popleft())
            if not out:
                self._worker = None
            return out

    def _drain(self) -> None:
        while not self.stop.is_set():
            ids = self._next_batch()
            if not ids:
                return
            try:
                embed_rows(self.store, self.embedder, ids, self)
            except Exception as e:  # noqa: BLE001 - drop the batch; the rows stay pending
                self.failed += len(ids)
                logger.warning("nisso_memory embedding batch failed: %s", type(e).__name__)


def embed_rows(store, embedder: Embedder, ids: list[int], counter: Any = None) -> tuple[int, int]:
    """Embed the given live rows and store the vectors. Returns ``(embedded, skipped)``; raises on an
    embedder failure."""
    if not ids:
        return 0, 0
    rows = store.query(f"SELECT id, content, keywords FROM memories WHERE retracted_at IS NULL AND id IN"
                       f" ({','.join('?' * len(ids))})", list(ids))
    if not rows:
        return 0, 0
    order = {i: k for k, i in enumerate(ids)}
    rows = sorted(rows, key=lambda r: order.get(r["id"], 0))  # keep the caller's order (newest first)
    identity = embedder.identity
    vecs = embedder.embed([passage_text(r["content"], r["keywords"]) for r in rows], "passage")
    if not vecs or len(vecs) != len(rows):
        raise EmbedderError("embedder returned no vectors")
    done = skipped = 0
    for r, v in zip(rows, vecs):
        if store.set_embedding(r["id"], v, identity, expect_content=r["content"], expect_keywords=r["keywords"]):
            done += 1
        else:
            skipped += 1  # the row changed meanwhile: its new text gets its own embedding
    if counter is not None:
        counter.embedded += done
    return done, skipped


# -- backfill -----------------------------------------------------------------------


def pending_count(store, identity: str | None) -> int:
    """Live rows without a vector of ``identity`` (none: nothing is pending)."""
    if not identity or identity == "none":
        return 0
    return int(store.query("SELECT count(*) AS n FROM memories WHERE retracted_at IS NULL"
                           " AND (embedding_model IS NULL OR embedding_model != ?)", (identity,))[0]["n"])


def backfill(store, embedder: Embedder, *, batch: int = BATCH, stop: threading.Event | None = None) -> dict:
    """Re-embed every live row whose vector is missing or from another identity, newest first, in
    batches. A failed batch is counted and skipped (no retry loop); ``stop`` ends it between batches."""
    identity = getattr(embedder, "identity", "none")
    out = {"attempted": 0, "embedded": 0, "failed": 0}
    if identity == "none":
        return out
    ids = [r["id"] for r in store.query(
        "SELECT id FROM memories WHERE retracted_at IS NULL AND (embedding_model IS NULL OR embedding_model != ?)"
        " ORDER BY created_at DESC, id DESC", (identity,))]
    for start in range(0, len(ids), batch):
        if stop is not None and stop.is_set():
            break
        chunk = ids[start:start + batch]
        out["attempted"] += len(chunk)
        try:
            done, _skipped = embed_rows(store, embedder, chunk)
            out["embedded"] += done
        except Exception as e:  # noqa: BLE001
            out["failed"] += len(chunk)
            logger.warning("nisso_memory backfill batch failed: %s", type(e).__name__)
    return out
