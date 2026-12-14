"""Task 6: vector branch, median floor and RRF hybrid search (ported from Marveen)."""

from __future__ import annotations

import math

import pytest

from nisso_memory import store as st
from nisso_memory.search import FloorParams, hybrid, vector, vector_floor
from nisso_memory.vectors import pack

M = "test:emb@4"


@pytest.fixture
def s(hermes_home, clock):
    s = st.Store(st.db_path(hermes_home), now=clock, tz=clock.tz)
    yield s
    s.close()


def vec_at(sim: float) -> bytes:
    """A unit 4-d vector whose dot product with Q is ``sim``."""
    return pack([sim, math.sqrt(max(0.0, 1 - sim * sim)), 0.0, 0.0])


Q = pack([1.0, 0.0, 0.0, 0.0])


def add(s, content, sim, *, agent="a", tier="warm", model=M, created_at=None):
    i = s.insert(agent, content, tier=tier, created_at=created_at)
    assert s.set_embedding(i, vec_at(sim), model, expect_content=content)
    return i


def plateau(s, n=12, sim=0.0):
    return [add(s, f"háttérzaj sor {i}", sim) for i in range(n)]


def test_floor_median_plus_margin():
    p = FloorParams()
    assert (p.margin, p.baseline_min_rows, p.small_corpus_min) == (0.10, 10, 0.72)
    assert vector_floor([0.1 * i for i in range(11)], p) == pytest.approx(0.5 + 0.10)
    assert vector_floor([0.1 * i for i in range(12)], p) == pytest.approx(0.55 + 0.10)
    assert vector_floor([0.3] * 10, FloorParams(margin=0.2)) == pytest.approx(0.5)


def test_small_corpus_absolute_floor():
    assert vector_floor([0.1] * 9, FloorParams()) == 0.72
    assert vector_floor([], FloorParams()) == 0.72
    assert vector_floor([0.1] * 4, FloorParams(baseline_min_rows=5, small_corpus_min=0.5)) == 0.5


def test_vector_branch_ranks_and_reports_floor(s):
    plateau(s)
    hi = add(s, "nagyon hasonló", 0.9)
    hits, floor = vector(s, "a", Q, M, limit=3)
    assert floor == pytest.approx(0.10, abs=1e-6)
    assert hits[0].row["id"] == hi and hits[0].match_kind == "vector"
    assert hits[0].similarity == pytest.approx(0.9, abs=1e-6)
    assert len(hits) == 3


def test_below_floor_kept_only_with_lexical_support(s):
    plateau(s)
    lex = add(s, "A kazán karbantartása novemberben esedékes.", 0.05)
    nolex = add(s, "Valami egészen más téma.", 0.05)
    strong = add(s, "Fűtésrendszer szerviz időpont.", 0.9)
    hits, trace = hybrid(s, "a", "kazán", Q, M, limit=5)
    ids = [h.row["id"] for h in hits]
    assert strong in ids and lex in ids and nolex not in ids
    assert trace.vector_dropped >= 1
    kinds = {h.row["id"]: h.match_kind for h in hits}
    assert kinds[lex] == "lexical+vector" and kinds[strong] == "vector"


def test_other_model_rows_never_scored(s):
    plateau(s)
    other = add(s, "más modell vektora", 0.99, model="other:emb@4")
    mine = add(s, "saját modell vektora", 0.8)
    hits, _ = vector(s, "a", Q, M, limit=20)
    ids = [h.row["id"] for h in hits]
    assert other not in ids and mine in ids
    hits, _ = hybrid(s, "a", "zzzz", Q, M, limit=5)
    assert other not in [h.row["id"] for h in hits]


def test_vector_scope_tier_date_shared_retracted(s, clock):
    plateau(s)
    shared = add(s, "közös tudás", 0.9, agent="b", tier="shared")
    foreign = add(s, "más ügynök sora", 0.95, agent="b")
    gone = add(s, "visszavont sor", 0.97)
    s.retract(gone, "a")
    old_hot = add(s, "régi forró sor", 0.85, tier="hot", created_at=clock.t - 40 * 86400)
    ids = [h.row["id"] for h in vector(s, "a", Q, M, limit=30)[0]]
    assert shared in ids and foreign not in ids and gone not in ids
    assert [h.row["id"] for h in vector(s, "a", Q, M, limit=5, tier="hot")[0]] == [old_hot]
    hits, _ = vector(s, "a", Q, M, limit=5, ts=(clock.t - 41 * 86400, clock.t - 39 * 86400))
    assert [h.row["id"] for h in hits] == [old_hot]


def test_rrf_k60_and_weights(s, clock):
    plateau(s)
    both = add(s, "kazán szerviz", 0.9)
    lex_only = add(s, "kazán csere", -0.5, created_at=clock.t - 86400)
    hits, _ = hybrid(s, "a", "kazán", Q, M, limit=5, w_fts=2.0, w_vec=0.5)
    by = {h.row["id"]: h for h in hits}
    assert by[both].score == pytest.approx(2.0 / 61 + 0.5 / 61)
    assert by[lex_only].score == pytest.approx(2.0 / 62)
    hits, _ = hybrid(s, "a", "kazán", Q, M, limit=5, k=10)
    by = {h.row["id"]: h for h in hits}
    assert by[both].score == pytest.approx(1 / 11 + 1 / 11)


def test_rrf_exact_scores(s):
    plateau(s)
    a = add(s, "alfa egyedi", 0.9)
    b = add(s, "beta egyedi", 0.8)
    hits, _ = hybrid(s, "a", "alfa", Q, M, limit=5, k=60, w_fts=1.0, w_vec=1.0)
    by = {h.row["id"]: h for h in hits}
    assert by[a].score == pytest.approx(1 / 61 + 1 / 61)
    assert by[a].match_kind == "lexical+vector"
    assert by[b].score == pytest.approx(1 / 62)
    assert by[b].match_kind == "vector"
    assert [h.row["id"] for h in hits][:2] == [a, b]


def test_match_kind_labels(s):
    plateau(s)
    lv = add(s, "zongora hangolás", 0.9)
    v = add(s, "hangszer karbantartás", 0.85)
    lx = add(s, "zongora szállítás", -0.5)
    hits, trace = hybrid(s, "a", "zongora", Q, M, limit=3)
    kinds = {h.row["id"]: h.match_kind for h in hits}
    assert kinds[lv] == "lexical+vector" and kinds[v] == "vector" and kinds[lx] == "lexical"
    assert all((h.similarity is None) == (h.match_kind == "lexical") for h in hits)
    assert trace.fts_hits == 2 and not trace.vector_only and trace.fts_match == "strict"


def test_trace_vector_only(s):
    plateau(s)
    v = add(s, "hangszer karbantartás", 0.9)
    hits, trace = hybrid(s, "a", "xylofon", Q, M, limit=5)
    assert [h.row["id"] for h in hits] == [v]
    assert trace.vector_only is True and trace.fts_hits == 0 and trace.vector_hits == 1
    assert trace.fts_match == "none"


def test_qvec_none_is_lexical_only(s):
    plateau(s)
    lx = add(s, "zongora szállítás", -0.5)
    add(s, "hangszer karbantartás", 0.9)
    for qvec, model in ((None, None), (None, M), (Q, None)):
        hits, trace = hybrid(s, "a", "zongora", qvec, model, limit=5)
        assert [h.row["id"] for h in hits] == [lx]
        assert hits[0].match_kind == "lexical" and trace.vector_hits == 0 and not trace.vector_only


def test_relaxed_lexical_reported_in_trace(s):
    i = add(s, "A felmondási idő 30 nap.", 0.0)
    hits, trace = hybrid(s, "a", "meddig tart a felmondási idő", None, None)
    assert [h.row["id"] for h in hits] == [i] and trace.fts_relaxed and trace.fts_match == "relaxed"
