"""Grid-search the floor, weights and recall gate for one embedder identity on the eval set and
write the entry into ``calibration.json``.

    python -m nisso_memory.eval.calibrate --embedder none|local|api [--local-dir DIR] [--dry-run]

Objective (spec §10): maximise auto-inject recall subject to a nonsense false rate of 0 and an
inject precision ≥ 0.9; ties go to recall@5, then MRR, then the more conservative setting (higher
margin, small-corpus floor and lexical floor; require_both off).

The grid is tuned on 2/3 of the queries and reported on the held-out 1/3 (run.split; review B, I4):
``measured.tune`` is in-sample, ``measured.held_out`` is not, ``measured.all`` is the whole set.
"""

from __future__ import annotations

import argparse
import json
import sys
import tempfile
from datetime import date
from pathlib import Path

from .. import recall as rc
from .. import search
from ..calibration import CALIBRATION_FILE, params_for
from . import run

MARGINS = [round(0.04 + 0.02 * i, 2) for i in range(9)]           # 0.04 .. 0.20
SMALL_CORPUS_MINS = [round(0.60 + 0.05 * i, 2) for i in range(6)]  # 0.60 .. 0.85
W_VECS = [0.5, 1.0, 1.5, 2.0]
LEXICAL_FLOORS = [round(0.20 + 0.05 * i, 2) for i in range(9)]    # 0.20 .. 0.60
MIN_PRECISION = 0.9
METRICS = ("recall@5", "mrr", "inject_precision", "inject_recall", "nonsense_false_rate", "injected")


def _key(res: dict, margin: float, scm: float, lex: float, both: bool) -> tuple:
    return (res["inject_recall"], res["recall@5"], res["mrr"], margin, scm, lex, not both)


def calibrate(identity: str, embedder, *, corpus=None, queries=None) -> dict:
    """The best entry for ``identity`` (see module docstring). ``small_corpus_min`` only applies below
    10 scored rows, which the eval corpus never is: it takes the most conservative grid value."""
    if corpus is None or queries is None:
        corpus, queries = run.load()
    vectorised = identity != "none"
    with tempfile.TemporaryDirectory() as tmp:
        store, ids = run.build_store(tmp, corpus, embedder)
        try:
            qvecs = run._embed_queries(embedder, queries)
            model = identity if vectorised else None
            tune, held = run.split(queries)
            tune_q = run.subset(queries, tune)
            best = None
            for margin in (MARGINS if vectorised else [search.FloorParams().margin]):
                for w_vec in (W_VECS if vectorised else [1.0]):
                    floor = search.FloorParams(margin=margin, small_corpus_min=max(SMALL_CORPUS_MINS))
                    searched = {both: run.run_searches(store, queries, qvecs, model, floor, (1.0, w_vec),
                                                       with_vector_recall=both)
                                for both in ([False, True] if vectorised else [False])}
                    for both, rows in searched.items():
                        for lex in LEXICAL_FLOORS:
                            gate = rc.Gate(lexical_floor=lex, require_both=both)
                            res = run.score(tune_q, ids, run.subset(rows, tune), gate, identity)
                            if res["nonsense_false_rate"] != 0 or res["inject_precision"] < MIN_PRECISION:
                                continue
                            k = _key(res, margin, max(SMALL_CORPUS_MINS), lex, both)
                            if best is None or k > best[0]:
                                best = (k, margin, w_vec, lex, both, res, rows)
        finally:
            store.close()
    if best is None:
        raise RuntimeError(f"no setting meets the constraints for {identity}")
    _k, margin, w_vec, lex, both, res, rows = best
    gate = rc.Gate(lexical_floor=lex, require_both=both)
    pick = lambda r: {k: r[k] for k in METRICS}  # noqa: E731
    held_q = run.subset(queries, held)
    measured = {
        "split": run.SPLIT_NOTE,
        "tune": pick(res),
        "held_out": pick(run.score(held_q, ids, run.subset(rows, held), gate, identity)),
        "all": pick(run.score(queries, ids, rows, gate, identity)),
    }
    return {"margin": margin, "small_corpus_min": max(SMALL_CORPUS_MINS), "w_fts": 1.0, "w_vec": w_vec,
            "lexical_floor": lex, "require_both": both, "measured": measured, "date": date.today().isoformat()}


def write_entry(identity: str, e: dict, path: Path = CALIBRATION_FILE) -> None:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        data = {}
    data["version"] = 1
    data["corpus_sha256"] = run.corpus_sha256()
    data.setdefault("identities", {})[identity] = e
    data["identities"] = dict(sorted(data["identities"].items()))
    path.write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="nisso_memory.eval.calibrate")
    ap.add_argument("--embedder", default="none", choices=["none", "local", "api"])
    ap.add_argument("--local-dir")
    ap.add_argument("--dry-run", action="store_true")
    a = ap.parse_args(argv)
    emb = run.make_embedder(a.embedder, a.local_dir)
    before = params_for(emb.identity)
    e = calibrate(emb.identity, emb)
    print(json.dumps({emb.identity: e}, indent=2, ensure_ascii=False))
    print(f"(previous: {before})", file=sys.stderr)
    if not a.dry_run:
        write_entry(emb.identity, e)
    return 0


if __name__ == "__main__":
    sys.exit(main())
