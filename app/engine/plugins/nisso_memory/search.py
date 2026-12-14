# Ported from Marveen (https://github.com/Szotasz/marveen), MIT License,
# Copyright (c) 2026 Szotasz. See LICENSE-MARVEEN. Changes: Python port of the FTS, recency and hybrid search of src/db.ts.
"""Memory search: FTS5 strict→relaxed with a recency re-rank, a vector branch with a
median-relative floor, and Reciprocal Rank Fusion of the two.

Standalone: imports nothing from the engine.
"""

from __future__ import annotations

import math
import re
import sqlite3
import threading
from dataclasses import dataclass
from typing import Literal

from . import vectors
from .stopwords import is_stopword

MAX_TOKENS = 20
MAX_TOKEN_LEN = 64

# score = λ·relevance + (1−λ)·recency, recency = exp(−age/τ). Relevance stays dominant but
# near-ties go to the newer memory, so a stale fact does not outrank its own correction.
RECENCY_LAMBDA = 0.7
RECENCY_TAU_SEC = 7 * 86400
# Candidates fetched per requested row before re-ranking.
RECENCY_OVERSAMPLE = 4

_PUNCT = re.compile(r"[^\w\s]|_")

LexicalMatch = Literal["strict", "relaxed", "fallback", "none"]


@dataclass
class Hit:
    row: sqlite3.Row
    match_kind: str  # lexical | vector | lexical+vector
    score: float
    similarity: float | None = None
    lexical_rank: float | None = None


def fts_tokens(q: str) -> list[str]:
    """Lowercased tokens, punctuation turned into spaces (so ``rank-check`` splits the way unicode61
    indexed it), at most 20 tokens of at most 64 characters. Lowercasing also turns FTS5's
    AND/OR/NOT/NEAR operators into ordinary terms."""
    sanitized = _PUNCT.sub(" ", (q or "").lower()).strip()
    if not sanitized:
        return []
    return [t[:MAX_TOKEN_LEN] for t in sanitized.split()[:MAX_TOKENS]]


def strict_expr(q: str) -> str:
    """Every token as a prefix match; a space between FTS5 terms is an implicit AND."""
    return " ".join(t + "*" for t in fts_tokens(q))


def relaxed_expr(q: str) -> str:
    """The OR expression of the relaxed pass: the tokens minus filler words and one-character
    tokens. Digit tokens of two or more characters are content and stay (``mennyi 5000``).
    Empty when only filler remains, and then no relaxed pass runs."""
    return " OR ".join(t + "*" for t in fts_tokens(q) if len(t) > 1 and not is_stopword(t))


def recency_score(rank: float, created_at: int, now: int, lam: float = RECENCY_LAMBDA,
                  tau: float = RECENCY_TAU_SEC) -> float:
    """FTS5 rank is bm25 (negative, more negative = better), normalised to 0..1 via −r/(1−r)."""
    relevance = -rank / (1 - rank) if rank < 0 else 0.0
    age = max(0, now - created_at)
    return lam * relevance + (1 - lam) * math.exp(-age / tau)


def _scope_sql(alias: str, tier: str | None, ts: tuple[int, int] | None, no_guests: bool = False) -> tuple[str, list]:
    """The agent's own rows plus shared rows of any agent, live only, with tier and date in SQL
    (applied ahead of any LIMIT, so a filter never truncates the answer). ``no_guests``: only the owner's side."""
    p = f"{alias}." if alias else ""
    sql = f"({p}agent_id = ? OR {p}tier = 'shared') AND {p}retracted_at IS NULL"
    params: list = []
    if tier is not None:
        sql += f" AND {p}tier = ?"
        params.append(tier)
    if ts is not None:
        sql += f" AND {p}created_at >= ? AND {p}created_at <= ?"
        params += [int(ts[0]), int(ts[1])]
    if no_guests:
        sql += f" AND {p}author IS NULL"
    return sql, params


def _is_lock_error(e: sqlite3.OperationalError) -> bool:
    msg = str(e).lower()
    return "locked" in msg or "busy" in msg


def _escape_like(s: str) -> str:
    return s.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


def lexical(store, agent_id: str, q: str, *, limit: int = 5, tier: str | None = None,
            ts: tuple[int, int] | None = None, allow_relaxed: bool = True,
            no_guests: bool = False) -> tuple[list[Hit], LexicalMatch]:
    """Strict AND first; only if that finds nothing (and the caller allows it) an OR pass. The pass
    that answered is reported, so "no memory of this" stays distinguishable from "the search worked
    hard to find something"."""
    now = store.now()
    scope, scope_params = _scope_sql("m", tier, ts, no_guests)
    sql = (f"SELECT m.*, f.rank AS rank FROM memories m JOIN memories_fts f ON m.id = f.rowid"
           f" WHERE f.memories_fts MATCH ? AND {scope} ORDER BY rank LIMIT ?")

    def run(expr: str) -> list[sqlite3.Row]:
        return store.query(sql, [expr, agent_id, *scope_params, limit * RECENCY_OVERSAMPLE])

    def ranked(rows: list[sqlite3.Row]) -> list[Hit]:
        hits = [Hit(row=r, match_kind="lexical", score=recency_score(r["rank"], r["created_at"], now),
                    lexical_rank=r["rank"]) for r in rows]
        hits.sort(key=lambda h: h.score, reverse=True)
        return hits[:limit]

    strict = strict_expr(q)
    if not strict:
        return [], "none"
    try:
        rows = run(strict)
        if rows:
            return ranked(rows), "strict"
        if not allow_relaxed:
            return [], "none"
        relaxed = relaxed_expr(q)
        if not relaxed or relaxed == strict:
            return [], "none"
        rows = run(relaxed)
        return (ranked(rows), "relaxed") if rows else ([], "none")
    except sqlite3.OperationalError as e:
        if _is_lock_error(e):
            raise  # a busy DB is not an FTS syntax problem: surface it, never answer a LIKE search as "strict"
        # An expression FTS5 still refuses: fall back to a plain substring match (Marveen's LIKE path).
        pattern = f"%{_escape_like(q.strip())}%"
        scope, scope_params = _scope_sql("", tier, ts, no_guests)
        rows = store.query(
            f"SELECT * FROM memories WHERE {scope} AND (content LIKE ? ESCAPE '\\' OR keywords LIKE ? ESCAPE '\\')"
            f" ORDER BY accessed_at DESC, id DESC LIMIT ?", [agent_id, *scope_params, pattern, pattern, limit])
        return [Hit(row=r, match_kind="lexical", score=0.0) for r in rows], ("fallback" if rows else "none")


# -- vector branch ----------------------------------------------------------
#
# Without a floor the vector branch always answers with its top-N, however unrelated (Marveen
# measured hybrid ``q=zebra`` returning 5 vector-only rows). An absolute cosine floor cannot fix
# that, because scores sit on a query-dependent plateau; the height ABOVE the query's median
# similarity to the corpus does. Below ``baseline_min_rows`` scored rows a median describes
# nothing, so a small corpus takes an absolute floor. Lexical hits are never subject to either.
# Marveen's 0.10 / 10 / 0.72 were calibrated on nomic-embed-text: here they are only the
# uncalibrated fallback; calibration.json sets margin and small_corpus_min per embedder identity.


@dataclass
class FloorParams:
    margin: float = 0.10
    baseline_min_rows: int = 10
    small_corpus_min: float = 0.72


@dataclass
class Trace:
    fts_hits: int = 0
    vector_hits: int = 0  # vector rows that entered the fusion: above the floor, or vouched for lexically
    fts_relaxed: bool = False
    vector_only: bool = False  # every returned row came from the vector branch alone
    vector_dropped: int = 0  # vector-only rows dropped for scoring below the floor
    fts_match: str = "none"  # strict | relaxed | fallback (LIKE) | none
    floor: float | None = None


def vector_floor(scores: list[float], p: FloorParams) -> float:
    """``median(scores) + margin``; ``small_corpus_min`` below ``baseline_min_rows`` scored rows."""
    if len(scores) < p.baseline_min_rows:
        return p.small_corpus_min
    srt = sorted(scores)
    mid = len(srt) // 2
    median = srt[mid] if len(srt) % 2 else (srt[mid - 1] + srt[mid]) / 2
    return median + p.margin


class VectorCache:
    """Per-store cache of embedding BLOBs, so a query does not re-read every vector. An entry is
    keyed by row id and fingerprinted by (model, length, first 16 bytes): a re-embedded row (new
    text, another model) reads as a miss and is fetched again. Several processes share the DB, so
    the fingerprint is read from SQL on every query; only the BLOBs are cached."""

    MAX_ROWS = 200_000

    def __init__(self):
        self._lock = threading.Lock()
        self._rows: dict[int, tuple[str, int, bytes, bytes]] = {}

    def get(self, i: int, model: str, n: int, fp: bytes) -> bytes | None:
        e = self._rows.get(i)
        if e is not None and e[0] == model and e[1] == n and e[2] == fp:
            return e[3]
        return None

    def put(self, i: int, model: str, blob: bytes) -> None:
        with self._lock:
            if len(self._rows) >= self.MAX_ROWS:
                self._rows.clear()
            self._rows[i] = (model, len(blob), bytes(blob[:16]), bytes(blob))

    def __len__(self) -> int:
        return len(self._rows)


def _vector_cache(store) -> VectorCache | None:
    c = getattr(store, "vector_cache", None)
    return c if isinstance(c, VectorCache) else None


def _load_vectors(store, model: str, scope: str, params: list, qlen: int) -> tuple[list[int], list[bytes]]:
    cache = _vector_cache(store)
    if cache is None:
        rows = store.query(f"SELECT id, embedding FROM memories WHERE embedding IS NOT NULL AND embedding_model = ?"
                           f" AND {scope}", [model, *params])
        rows = [r for r in rows if len(r["embedding"]) == qlen]
        return [r["id"] for r in rows], [r["embedding"] for r in rows]
    fps = store.query(f"SELECT id, length(embedding) AS n, substr(embedding, 1, 16) AS fp FROM memories"
                      f" WHERE embedding IS NOT NULL AND embedding_model = ? AND {scope}", [model, *params])
    ids: list[int] = []
    blobs: dict[int, bytes] = {}
    missing: list[int] = []
    for r in fps:
        if r["n"] != qlen:
            continue
        ids.append(r["id"])
        b = cache.get(r["id"], model, r["n"], bytes(r["fp"]))
        if b is None:
            missing.append(r["id"])
        else:
            blobs[r["id"]] = b
    for start in range(0, len(missing), 500):
        chunk = missing[start:start + 500]
        got = store.query(f"SELECT id, embedding FROM memories WHERE embedding_model = ? AND id IN"
                          f" ({','.join('?' * len(chunk))})", [model, *chunk])
        for r in got:
            if r["embedding"] is not None and len(r["embedding"]) == qlen:
                blobs[r["id"]] = bytes(r["embedding"])
                cache.put(r["id"], model, r["embedding"])
    ids = [i for i in ids if i in blobs]  # a row changed between the two reads is skipped
    return ids, [blobs[i] for i in ids]


def warm_vector_cache(store, model: str) -> int:
    """Read every vector of ``model`` into the store's cache (a background warm-up after startup, so
    the first recall does not pay for the cold read). Returns how many vectors are cached."""
    cache = _vector_cache(store)
    if cache is None or not model:
        return 0
    n = 0
    for r in store.query("SELECT id, embedding FROM memories WHERE embedding IS NOT NULL AND embedding_model = ?"
                         " AND retracted_at IS NULL", (model,)):
        cache.put(r["id"], model, r["embedding"])
        n += 1
    return n


def rows_by_id(store, ids: list[int]) -> dict[int, sqlite3.Row]:
    if not ids:
        return {}
    rows = store.query(f"SELECT * FROM memories WHERE id IN ({','.join('?' * len(ids))})", list(ids))
    return {r["id"]: r for r in rows}


def vector(store, agent_id: str, qvec: bytes, model: str, *, limit: int, tier: str | None = None,
           ts: tuple[int, int] | None = None, floor: FloorParams | None = None) -> tuple[list[Hit], float]:
    """Top ``limit`` rows by similarity among rows embedded by ``model`` (same identity only: a
    vector from another model with the same dimension cannot be told apart by length), and the
    floor computed over EVERY scored row (the plateau is a property of the corpus, not the top)."""
    scope, params = _scope_sql("", tier, ts)
    ids, blobs = _load_vectors(store, model, scope, [agent_id, *params], len(qvec))
    sims = vectors.dots(qvec, blobs)
    fl = vector_floor(sims, floor or FloorParams())
    order = sorted(range(len(ids)), key=lambda i: sims[i], reverse=True)[:limit]
    rows = rows_by_id(store, [ids[i] for i in order])
    hits = []
    for i in order:
        row = rows.get(ids[i])
        if row is not None:  # a row deleted between the two reads is skipped
            hits.append(Hit(row=row, match_kind="vector", score=sims[i], similarity=sims[i]))
    return hits, fl


def hybrid(store, agent_id: str, q: str, qvec: bytes | None, model: str | None, *, limit: int = 5,
           tier: str | None = None, ts: tuple[int, int] | None = None, k: int = 60, w_fts: float = 1.0,
           w_vec: float = 1.0, floor: FloorParams | None = None,
           allow_relaxed: bool = True) -> tuple[list[Hit], Trace]:
    """FTS (strict→relaxed, labelled) and vector branches, each with ``2·limit`` candidates, fused by
    RRF (``w/(k+rank+1)`` per branch). A vector row below the floor survives only when the lexical
    branch found it too. Without ``qvec``/``model`` the answer is the lexical branch alone."""
    trace = Trace()
    lex_hits, match = lexical(store, agent_id, q, limit=limit * 2, tier=tier, ts=ts, allow_relaxed=allow_relaxed)
    trace.fts_hits = len(lex_hits)
    trace.fts_match = match
    trace.fts_relaxed = match == "relaxed"
    lex_ids = {h.row["id"] for h in lex_hits}

    vec_hits: list[Hit] = []
    if qvec is not None and model:
        raw, fl = vector(store, agent_id, qvec, model, limit=limit * 2, tier=tier, ts=ts, floor=floor)
        trace.floor = fl
        vec_hits = [h for h in raw if h.similarity >= fl or h.row["id"] in lex_ids]
        trace.vector_dropped = len(raw) - len(vec_hits)
    trace.vector_hits = len(vec_hits)
    trace.vector_only = not lex_hits and bool(vec_hits)

    scores: dict[int, float] = {}
    rows: dict[int, sqlite3.Row] = {}
    lex_rank: dict[int, float] = {}
    sim: dict[int, float] = {}
    for rank, h in enumerate(lex_hits):
        i = h.row["id"]
        scores[i] = scores.get(i, 0.0) + w_fts / (k + rank + 1)
        rows[i] = h.row
        lex_rank[i] = h.lexical_rank
    for rank, h in enumerate(vec_hits):
        i = h.row["id"]
        scores[i] = scores.get(i, 0.0) + w_vec / (k + rank + 1)
        rows.setdefault(i, h.row)
        sim[i] = h.similarity
    ranked = sorted(scores.items(), key=lambda kv: kv[1], reverse=True)[:limit]
    out = []
    for i, score in ranked:
        lexical_hit, vector_hit = i in lex_ids, i in sim
        kind = "lexical+vector" if lexical_hit and vector_hit else "lexical" if lexical_hit else "vector"
        out.append(Hit(row=rows[i], match_kind=kind, score=score, similarity=sim.get(i),
                       lexical_rank=lex_rank.get(i)))
    return out, trace
