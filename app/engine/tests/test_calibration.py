"""Task 17: per-embedder calibration of floors, weights and the recall gate."""

from __future__ import annotations

import json

import pytest

from nisso_memory import calibration, search
from nisso_memory import embedders as em
from nisso_memory.eval import calibrate, run
from nisso_memory.provider import NissoMemoryProvider
from nisso_memory.recall import Gate


def test_unknown_identity_lexical_only():
    floor, gate, w = calibration.params_for("openai:text-embedding-3-small@512")
    assert (floor.margin, floor.small_corpus_min, floor.baseline_min_rows) == (0.10, 0.72, 10)
    assert gate.require_both is False and gate.lexical_floor == Gate().lexical_floor and w == (1.0, 1.0)
    assert calibration.params_for("never:seen@1")[1].require_both is False


def test_committed_entries_shape():
    data = calibration.load()
    assert data["version"] == 1 and "none" in data["identities"]
    for ident, e in data["identities"].items():
        assert {"margin", "small_corpus_min", "w_fts", "w_vec", "lexical_floor", "require_both", "measured",
                "date"} <= set(e), ident
        m = e["measured"]
        assert {"split", "tune", "held_out", "all"} <= set(m), ident  # in-sample vs held-out (review B, I4)
        assert m["tune"]["nonsense_false_rate"] == 0 and m["tune"]["inject_precision"] >= 0.9
    assert calibration.params_for("none")[1].require_both is False  # none never trusts a vector branch


def test_none_entry_matches_runner_metrics(tmp_path):
    corpus, queries = run.load()
    emb = em.NoneEmbedder()
    floor, gate, weights = calibration.params_for("none")
    store, ids = run.build_store(tmp_path, corpus, emb)
    try:
        res = run.evaluate(store, queries, emb, gate, floor, weights, ids=ids)
    finally:
        store.close()
    measured = calibration.entry("none")["measured"]["all"]
    for k in ("recall@5", "mrr", "inject_precision", "inject_recall", "nonsense_false_rate", "injected"):
        assert res[k] == measured[k], k


def test_split_is_a_partition_and_held_out_shares_no_expected_note():
    _, queries = run.load()
    tune, held = run.split(queries)
    assert sorted(tune + held) == list(range(len(queries)))
    assert len(queries) // 4 <= len(held) <= len(queries) // 2
    assert {"hu", "en"} <= {q["lang"] for q in run.subset(queries, held)}
    # Review C (I4): a hu/en pair expecting the same note never straddles the split.
    tune_notes = {k for q in run.subset(queries, tune) for k in q["expect"]}
    held_notes = {k for q in run.subset(queries, held) for k in q["expect"]}
    assert held_notes and not (tune_notes & held_notes)


def test_split_groups_overlapping_expectations():
    qs = [{"expect": ["a"]}, {"expect": ["b"]}, {"expect": ["c"]}, {"expect": ["c", "d"]}, {"expect": ["d"]},
          {"expect": []}, {"expect": []}, {"expect": []}]
    tune, held = run.split(qs)
    assert held == [2, 3, 4, 5]
    assert tune == [0, 1, 6, 7]


def test_corpus_hash_mismatch_warns():
    # A corpus edit changes the hash: recalibrate (python -m nisso_memory.eval.calibrate) and commit.
    assert calibration.load()["corpus_sha256"] == run.corpus_sha256()


def test_none_calibration_reproducible():
    e = calibrate.calibrate("none", em.NoneEmbedder())
    committed = calibration.entry("none")
    assert {k: e[k] for k in ("margin", "w_vec", "lexical_floor", "require_both")} == \
           {k: committed[k] for k in ("margin", "w_vec", "lexical_floor", "require_both")}


def test_bad_values_fall_back(tmp_path):
    p = tmp_path / "c.json"
    p.write_text(json.dumps({"identities": {"x:y@2": {"margin": "big", "w_vec": -1, "lexical_floor": 0.4,
                                                       "require_both": True}}}))
    floor, gate, w = calibration.params_for("x:y@2", p)
    assert floor.margin == 0.10 and w == (1.0, 1.0) and gate.lexical_floor == 0.4 and gate.require_both
    p.write_text("{broken")
    assert calibration.params_for("x:y@2", p)[1].require_both is False


def test_provider_reads_calibration(hermes_home, clock):
    p = NissoMemoryProvider(now=clock)
    p.initialize("s", hermes_home=str(hermes_home))
    try:
        floor, gate, w_fts, w_vec = p._params()
        assert gate.lexical_floor == calibration.entry("none")["lexical_floor"]
        assert isinstance(floor, search.FloorParams)
    finally:
        p.shutdown()
