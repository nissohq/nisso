"""Task 16: the synthetic hu+en eval with the FTS-only embedder. Minimums pinned from the first honest
run (2026-12-11: recall@5 0.675, mrr 0.613, inject precision 1.0, nonsense false rate 0), rounded down
to 0.05. Never tune the corpus to pass."""

from __future__ import annotations

from nisso_memory import embedders as em
from nisso_memory import recall as rc
from nisso_memory import search
from nisso_memory.eval import run


def test_corpus_and_queries_shape():
    corpus, queries = run.load()
    keys = [r["key"] for r in corpus]
    assert 110 <= len(corpus) <= 130 and len(set(keys)) == len(keys)
    assert sum(1 for r in corpus if r.get("supersedes_key")) >= 5
    answerable = [q for q in queries if q["kind"] != "nonsense"]
    assert len(answerable) == 40 and len([q for q in queries if q["kind"] == "nonsense"]) == 20
    assert sum(q["lang"] == "hu" for q in answerable) == 24 and sum(q["lang"] == "en" for q in answerable) == 16
    assert {q["kind"] for q in answerable} == {"paraphrase", "inflected", "accentless", "date", "cross_lang", "keyword"}
    superseded = {r["supersedes_key"] for r in corpus if r.get("supersedes_key")}
    for q in answerable:
        assert q["expect"] and set(q["expect"]) <= set(keys) and not set(q["expect"]) & superseded


def test_eval_none_minimums(tmp_path):
    corpus, queries = run.load()
    emb = em.NoneEmbedder()
    store, ids = run.build_store(tmp_path, corpus, emb)
    try:
        res = run.evaluate(store, queries, emb, rc.Gate(), search.FloorParams(), ids=ids)
    finally:
        store.close()
    assert res["recall@5"] >= 0.65
    assert res["mrr"] >= 0.60
    assert res["nonsense_false_rate"] == 0
    assert res["inject_precision"] >= 0.9
    assert res["inject_recall"] >= 0.05
