"""Task 5: FTS strict/relaxed search with the recency re-rank (ported from Marveen)."""

from __future__ import annotations

import math

import pytest

from nisso_memory import store as st
from nisso_memory.search import fts_tokens, lexical, recency_score, relaxed_expr, strict_expr
from nisso_memory.stopwords import is_stopword

DAY = 86400


@pytest.fixture
def s(hermes_home, clock):
    s = st.Store(st.db_path(hermes_home), now=clock, tz=clock.tz)
    yield s
    s.close()


def test_tokens_and_expressions():
    assert fts_tokens("Rank-check, serper.dev!") == ["rank", "check", "serper", "dev"]
    assert fts_tokens("snake_case") == ["snake", "case"]
    assert len(fts_tokens(" ".join(f"w{i}" for i in range(30)))) == 20
    assert fts_tokens("x" * 100) == ["x" * 64]
    assert fts_tokens("  ?! ") == []
    assert strict_expr("Felmondási idő") == "felmondási* idő*"
    assert relaxed_expr("meddig tart a felmondási idő") == "tart* OR felmondási* OR idő*"
    assert relaxed_expr("a hogy nem x") == ""
    assert relaxed_expr("mennyi 5000 7") == "5000*"


def test_stopwords_folded():
    assert is_stopword("Miért") and is_stopword("miert") and is_stopword("the")
    assert is_stopword("Meddig") and not is_stopword("zebra") and not is_stopword("kávé")


def test_recency_score_formula():
    now = 1_000_000
    assert recency_score(-3.0, now, now) == pytest.approx(0.7 * 0.75 + 0.3)
    assert recency_score(0.5, now - 7 * DAY, now) == pytest.approx(0.3 * math.exp(-1))
    assert recency_score(-1.0, now + 50, now) == pytest.approx(0.7 * 0.5 + 0.3)  # future clamps to age 0


def test_strict_finds_inflected_prefix(s):
    i = s.insert("a", "A felmondási idő 30 nap a szerződés szerint.")
    hits, match = lexical(s, "a", "felmondás")
    assert match == "strict" and [h.row["id"] for h in hits] == [i]
    assert hits[0].match_kind == "lexical" and hits[0].similarity is None and hits[0].lexical_rank < 0


def test_relaxed_only_when_strict_empty_and_labelled(s):
    i = s.insert("a", "A felmondási idő 30 nap.")
    s.insert("a", "A kávéfőző a konyhában van.")
    hits, match = lexical(s, "a", "felmondási idő")
    assert match == "strict" and [h.row["id"] for h in hits] == [i]
    hits, match = lexical(s, "a", "meddig tart a felmondási idő")
    assert match == "relaxed" and [h.row["id"] for h in hits] == [i]
    hits, match = lexical(s, "a", "meddig tart a felmondási idő", allow_relaxed=False)
    assert match == "none" and hits == []


def test_zebra_a_hogy_nem_returns_nothing(s):
    for t in ("Azt mondta, hogy nem jön el a megbeszélésre.", "Nem tudom, hogy a számla megérkezett-e.",
              "A hogy és a nem minden mondatban ott van."):
        s.insert("a", t)
    hits, match = lexical(s, "a", "zebra a hogy nem")
    assert hits == [] and match == "none"


def test_digits_kept_in_relaxed(s):
    i = s.insert("a", "A napi limit 5000 forint.")
    hits, match = lexical(s, "a", "mennyi 5000")
    assert match == "relaxed" and [h.row["id"] for h in hits] == [i]


@pytest.mark.parametrize("q", ['NOT OR AND NEAR', '"unbalanced', "a:b", "(x", "*", "^start", "x AND", "NEAR(a b)",
                               "'; DROP TABLE memories; --", "-minus +plus", "{col}: y"])
def test_fts_operators_neutralised(s, q):
    s.insert("a", "not or and near words are plain here")
    hits, match = lexical(s, "a", q)
    assert match in ("strict", "relaxed", "none")
    assert s.query("SELECT count(*) AS n FROM memories")[0]["n"] == 1


def test_operator_words_are_terms(s):
    i = s.insert("a", "not or and near words are plain here")
    hits, match = lexical(s, "a", "NOT near")
    assert match == "strict" and [h.row["id"] for h in hits] == [i]


def test_recency_breaks_near_ties(s, clock):
    old = s.insert("a", "The reply tool is down.", created_at=clock.t - 30 * DAY)
    new = s.insert("a", "The reply tool is up.", created_at=clock.t - 1 * DAY)
    hits, _ = lexical(s, "a", "reply tool")
    assert [h.row["id"] for h in hits] == [new, old]
    assert hits[0].score > hits[1].score


def test_shared_rows_visible_to_other_agent(s):
    shared = s.insert("a", "A cég adószáma 12345678.", tier="shared")
    s.insert("a", "Az adószám privát jegyzete.", tier="warm")
    mine = s.insert("b", "Az adószám a számlán van.", tier="warm")
    hits, _ = lexical(s, "b", "adószám")
    assert sorted(h.row["id"] for h in hits) == sorted([shared, mine])


def test_retracted_excluded(s):
    i = s.insert("a", "elavult tény a bankszámláról")
    s.retract(i, "a")
    assert lexical(s, "a", "bankszámla") == ([], "none")


def test_tier_and_date_filters_in_sql(s, clock):
    for n in range(30):
        s.insert("a", f"projekt jegyzet {n}", tier="warm", created_at=clock.t - n * 60)
    hot = s.insert("a", "projekt jegyzet forró", tier="hot", created_at=clock.t - 40 * DAY)
    hits, _ = lexical(s, "a", "projekt jegyzet", limit=1, tier="hot")
    assert [h.row["id"] for h in hits] == [hot]
    hits, _ = lexical(s, "a", "projekt jegyzet", limit=1, ts=(clock.t - 41 * DAY, clock.t - 39 * DAY))
    assert [h.row["id"] for h in hits] == [hot]
    hits, _ = lexical(s, "a", "projekt", limit=5)
    assert len(hits) == 5


def test_locked_db_is_surfaced_not_like_fallback(hermes_home, clock):
    import sqlite3

    s = st.Store(st.db_path(hermes_home), now=clock, tz=clock.tz)
    s.insert("a", "liszt rendelés a malomtól")

    class Locked:
        def __init__(self, inner):
            self.inner = inner
            self.now = inner.now

        def query(self, sql, params=()):
            if "MATCH" in sql:
                raise sqlite3.OperationalError("database is locked")
            return self.inner.query(sql, params)

    with pytest.raises(sqlite3.OperationalError):
        lexical(Locked(s), "a", "liszt")
    s.close()
