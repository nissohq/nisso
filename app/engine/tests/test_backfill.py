"""Task 15: re-embed backfill on an identity change; pending rows are never scored."""

from __future__ import annotations

import threading

import pytest

from nisso_memory import embedders as em
from nisso_memory import search
from nisso_memory import store as st
from nisso_memory.provider import NissoMemoryProvider
from nisso_memory.vectors import pack


class Emb:
    kind = "local"

    def __init__(self, identity="new:emb@2", fail_on=None, stop=None, after=None):
        self.identity, self.fail_on, self.stop, self.after = identity, fail_on, stop, after
        self.batches: list[list[str]] = []

    def embed(self, texts, kind):
        self.batches.append(list(texts))
        if self.fail_on is not None and len(self.batches) == self.fail_on:
            raise em.EmbedderError("boom")
        if self.after is not None and len(self.batches) == self.after:
            self.stop.set()
        return [pack([1.0, 0.0]) for _ in texts]


@pytest.fixture
def s(hermes_home, clock):
    s = st.Store(st.db_path(hermes_home), now=clock, tz=clock.tz)
    yield s
    s.close()


def seed(s, clock, n, model="old:emb@2"):
    ids = []
    for k in range(n):
        i = s.insert("a", f"sor {k}", created_at=clock() - (n - k) * 60)
        if model:
            s.set_embedding(i, pack([0.0, 1.0]), model, expect_content=f"sor {k}")
        ids.append(i)
    return ids


def test_backfill_reembeds_on_identity_change(s, clock):
    ids = seed(s, clock, 5)
    s.insert("a", "kulcsszavas", keywords="liszt")
    gone = s.insert("a", "visszavont")
    s.retract(gone, "a")
    emb = Emb()
    assert em.pending_count(s, emb.identity) == 6
    r = em.backfill(s, emb, batch=4)
    assert r == {"attempted": 6, "embedded": 6, "failed": 0}
    assert emb.batches[0][0] == "kulcsszavas liszt"  # newest first, keywords included
    assert em.pending_count(s, emb.identity) == 0 and em.pending_count(s, "old:emb@2") == 6
    assert s.get(gone)["embedding_model"] is None
    assert em.backfill(s, emb)["attempted"] == 0
    assert em.pending_count(s, "none") == 0 and em.pending_count(s, None) == 0


def test_backfill_counts_failures(s, clock):
    seed(s, clock, 10, model=None)
    r = em.backfill(s, Emb(fail_on=2), batch=4)
    assert r == {"attempted": 10, "embedded": 6, "failed": 4}
    assert em.pending_count(s, "new:emb@2") == 4


def test_backfill_stops_on_event(s, clock):
    seed(s, clock, 10, model=None)
    stop = threading.Event()
    r = em.backfill(s, Emb(stop=stop, after=1), batch=4, stop=stop)
    assert r["attempted"] == 4 and r["embedded"] == 4


def test_old_identity_rows_pending_and_unscored(s, clock):
    old = seed(s, clock, 3)
    hits, _fl = search.vector(s, "a", pack([0.0, 1.0]), "new:emb@2", limit=5)
    assert hits == []  # same dimension, other identity: never scored
    hits, _fl = search.vector(s, "a", pack([0.0, 1.0]), "old:emb@2", limit=5)
    assert {h.row["id"] for h in hits} == set(old)


def test_provider_starts_backfill_when_pending(hermes_home, clock):
    s = st.Store(st.db_path(hermes_home), now=clock, tz=clock.tz)
    seed(s, clock, 3)
    s.close()
    emb = Emb()
    p = NissoMemoryProvider(now=clock, embedder=emb)
    p.initialize("s", hermes_home=str(hermes_home))
    try:
        p._join_threads(3)
        assert em.pending_count(p.store, emb.identity) == 0
    finally:
        p.shutdown()
    ro = NissoMemoryProvider(now=clock, embedder=Emb(identity="third:emb@2"))
    ro.initialize("s", hermes_home=str(hermes_home), agent_context="subagent")
    try:
        ro._join_threads(1)
        assert em.pending_count(ro.store, "third:emb@2") == 3  # read-only: no backfill
    finally:
        ro.shutdown()
