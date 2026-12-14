"""Recall / auto-inject evaluation over the synthetic corpus (see README.md).

    python -m nisso_memory.eval.run --embedder none|local|api [--local-dir DIR] [--json]

Standalone: imports nothing from the engine. ``api`` reads OPENAI_API_KEY or OPENROUTER_API_KEY.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import sys
import tempfile
from datetime import datetime
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo

from .. import embedders as em
from .. import recall as rc
from .. import search
from ..calibration import params_for
from ..dates import resolve_filter
from ..store import Store, db_path

HERE = Path(__file__).resolve().parent
CORPUS = HERE / "corpus.jsonl"
QUERIES = HERE / "queries.jsonl"
TZ = "Europe/Budapest"
AGENT = "eval"
# The corpus' "now": every days_ago is relative to it.
NOW = int(datetime(2026, 12, 10, 12, 0, tzinfo=ZoneInfo(TZ)).timestamp())
K = 5
RECALL_LIMIT = 8  # what prefetch searches before gating (provider.RECALL_SEARCH_LIMIT)


def corpus_sha256(path: Path = CORPUS) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def load(corpus: Path = CORPUS, queries: Path = QUERIES) -> tuple[list[dict], list[dict]]:
    rd = lambda p: [json.loads(l) for l in p.read_text(encoding="utf-8").splitlines() if l.strip()]  # noqa: E731
    return rd(corpus), rd(queries)


def build_store(tmp: str | os.PathLike, corpus: list[dict], embedder) -> tuple[Store, dict[str, int]]:
    """A fresh store under ``tmp`` holding the corpus at its relative dates; superseded rows retracted;
    every live row embedded by ``embedder`` (none: no vectors). Returns the store and key→id."""
    store = Store(db_path(tmp), now=lambda: NOW, tz=TZ)
    ids: dict[str, int] = {}
    for n, row in enumerate(corpus):
        created = NOW - int(row["days_ago"]) * 86400 - 3600 * (n % 7)
        ids[row["key"]] = store.insert(AGENT, row["content"], tier=row["tier"], keywords=row.get("keywords"),
                                       created_at=created)
    for row in corpus:
        old = row.get("supersedes_key")
        if old:
            store.retract(ids[old], AGENT)
            with store.tx() as c:
                c.execute("UPDATE memories SET supersedes = ? WHERE id = ?", (json.dumps([ids[old]]), ids[row["key"]]))
    if getattr(embedder, "identity", "none") != "none":
        r = em.backfill(store, embedder, batch=32)
        if r["failed"]:
            raise RuntimeError(f"embedding the corpus failed for {r['failed']} rows")
    return store, ids


def _embed_queries(embedder, queries: list[dict]) -> list[bytes | None]:
    if getattr(embedder, "identity", "none") == "none":
        return [None] * len(queries)
    out: list[bytes | None] = []
    texts = [q["q"] for q in queries]
    for i in range(0, len(texts), 32):
        out += embedder.embed(texts[i:i + 32], "query")
    return out


SPLIT_NOTE = ("held out by expected-note group: queries sharing an expected note (e.g. a hu/en pair) form one "
              "group, every third group (in file order) is held out; nonsense queries: index % 3 == 2. "
              "Held-out queries share no expected note with the tune queries")


def split(items: list) -> tuple[list[int], list[int]]:
    """(tune, held-out) indices of the query list. Answerable queries are grouped by their expected notes
    (connected components: two queries that expect a common note are in one group), so a held-out query
    never shares an expected note with a tune query (review C, I4). Every third group, in file order, is
    held out; nonsense queries are split by index. Deterministic."""
    parent = list(range(len(items)))

    def find(i: int) -> int:
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i

    owner: dict[str, int] = {}
    for i, q in enumerate(items):
        for key in q.get("expect") or []:
            if key in owner:
                parent[find(i)] = find(owner[key])
            else:
                owner[key] = i
    groups: list[int] = []
    for i, q in enumerate(items):
        if q.get("expect") and find(i) not in groups:
            groups.append(find(i))
    held_groups = {g for n, g in enumerate(groups) if n % 3 == 2}
    held = [i for i, q in enumerate(items)
            if (find(i) in held_groups if q.get("expect") else i % 3 == 2)]
    tune = [i for i in range(len(items)) if i not in held]
    return tune, held


def subset(xs: list, idx: list[int]) -> list:
    return [xs[i] for i in idx]


def run_searches(store: Store, queries: list[dict], qvecs: list, model: str | None, floor: search.FloorParams,
                 weights: tuple[float, float], *, with_vector_recall: bool) -> list[tuple[list[int], list, Any]]:
    """Per query: memory_search's top-5 ids (date filter applied) and the prefetch search's hits and
    trace (no date filter; the vector branch only when the gate may use it)."""
    w_fts, w_vec = weights
    out = []
    for q, qv in zip(queries, qvecs):
        ts = resolve_filter(q.get("date"), None, None, NOW, TZ) if q.get("date") else None
        hits, _ = search.hybrid(store, AGENT, q["q"], qv, model, limit=K, ts=ts, w_fts=w_fts, w_vec=w_vec,
                                floor=floor)
        rv = qv if with_vector_recall else None
        rhits, trace = search.hybrid(store, AGENT, q["q"], rv, model if rv is not None else None,
                                     limit=RECALL_LIMIT, w_fts=w_fts, w_vec=w_vec, floor=floor)
        out.append(([h.row["id"] for h in hits], rhits, trace))
    return out


def score(queries: list[dict], ids: dict[str, int], searched: list, gate: rc.Gate, identity: str) -> dict:
    per_kind: dict[str, dict] = {}
    rec, rr, inj_rec = [], [], []
    injected_total = injected_good = 0
    nonsense = nonsense_hit = 0
    for q, (got, rhits, trace) in zip(queries, searched):
        expect = {ids[k] for k in q["expect"] if k in ids}
        chosen = [h.row["id"] for h in rc.select_for_injection(rhits, trace, gate, trace.fts_match == "strict",
                                                               now=NOW)]
        kd = per_kind.setdefault(q["kind"], {"n": 0, "recall@5": 0.0, "injected": 0, "inject_hits": 0})
        kd["n"] += 1
        if q["kind"] == "nonsense":
            nonsense += 1
            nonsense_hit += 1 if chosen else 0
            kd["injected"] += len(chosen)
            continue
        r = len(expect & set(got)) / len(expect) if expect else 0.0
        first = next((i for i, x in enumerate(got) if x in expect), None)
        rec.append(r)
        rr.append(0.0 if first is None else 1.0 / (first + 1))
        good = len(expect & set(chosen))
        inj_rec.append(good / len(expect) if expect else 0.0)
        injected_total += len(chosen)
        injected_good += good
        kd["recall@5"] += r
        kd["injected"] += len(chosen)
        kd["inject_hits"] += good
    for kd in per_kind.values():
        kd["recall@5"] = round(kd["recall@5"] / kd["n"], 3) if kd["n"] else 0.0
    mean = lambda xs: sum(xs) / len(xs) if xs else 0.0  # noqa: E731
    return {
        "identity": identity,
        "recall@5": round(mean(rec), 3),
        "mrr": round(mean(rr), 3),
        "inject_precision": round(injected_good / injected_total, 3) if injected_total else 1.0,
        "inject_recall": round(mean(inj_rec), 3),
        "injected": injected_total,
        "nonsense_false_rate": round(nonsense_hit / nonsense, 3) if nonsense else 0.0,
        "per_kind": per_kind,
    }


def evaluate(store: Store, queries: list[dict], embedder, gate: rc.Gate, floor: search.FloorParams,
             weights: tuple[float, float] = (1.0, 1.0), *, ids: dict[str, int] | None = None,
             qvecs: list | None = None) -> dict:
    """recall@5 and MRR of memory_search (date filters applied), and the auto-inject metrics of the
    prefetch gate (no date filter, like prefetch): precision, recall, nonsense false rate."""
    identity = getattr(embedder, "identity", "none")
    model = None if identity == "none" else identity
    if qvecs is None:
        qvecs = _embed_queries(embedder, queries)
    searched = run_searches(store, queries, qvecs, model, floor, weights, with_vector_recall=gate.require_both)
    return score(queries, ids or {}, searched, gate, identity)


def make_embedder(name: str, local_dir: str | None = None):
    if name == "none":
        return em.NoneEmbedder()
    if name == "local":
        d = local_dir or os.environ.get("NISSO_MEMORY_LOCAL_DIR")
        if not em.local_dir_valid(d):
            raise SystemExit("local: pass --local-dir or set NISSO_MEMORY_LOCAL_DIR to a memory-local dir")
        return em.LocalE5Embedder(d)  # type: ignore[arg-type]
    if name == "api":
        if os.environ.get("OPENAI_API_KEY"):
            return em.api_for("https://api.openai.com/v1", os.environ["OPENAI_API_KEY"])
        if os.environ.get("OPENROUTER_API_KEY"):
            return em.api_for("https://openrouter.ai/api/v1", os.environ["OPENROUTER_API_KEY"])
        raise SystemExit("api: set OPENAI_API_KEY or OPENROUTER_API_KEY")
    raise SystemExit(f"unknown embedder {name}")


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="nisso_memory.eval.run")
    ap.add_argument("--embedder", default="none", choices=["none", "local", "api"])
    ap.add_argument("--local-dir")
    ap.add_argument("--json", action="store_true")
    a = ap.parse_args(argv)
    emb = make_embedder(a.embedder, a.local_dir)
    floor, gate, weights = params_for(emb.identity)
    corpus, queries = load()
    with tempfile.TemporaryDirectory() as tmp:
        store, ids = build_store(tmp, corpus, emb)
        try:
            res = evaluate(store, queries, emb, gate, floor, weights, ids=ids)
        finally:
            store.close()
    if a.json:
        print(json.dumps(res, indent=2, ensure_ascii=False))
    else:
        print(f"{res['identity']}: recall@5 {res['recall@5']}  mrr {res['mrr']}  inject precision "
              f"{res['inject_precision']}  inject recall {res['inject_recall']}  nonsense false rate "
              f"{res['nonsense_false_rate']}")
        for kind, kd in sorted(res["per_kind"].items()):
            print(f"  {kind:11s} n={kd['n']:2d} recall@5={kd['recall@5']} injected={kd['injected']}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
