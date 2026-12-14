"""Task 6: float32 vector BLOBs and the numpy / pure-Python dot products."""

from __future__ import annotations

import math
import random

import pytest

from nisso_memory import vectors


def test_pack_roundtrip_and_normalised():
    b = vectors.pack([3.0, 4.0])
    assert len(b) == 8 and vectors.dim(b) == 2
    a = vectors.unpack(b)
    assert a.typecode == "f"
    assert list(a) == pytest.approx([0.6, 0.8], abs=1e-7)
    assert math.fsum(x * x for x in a) == pytest.approx(1.0, abs=1e-6)
    assert list(vectors.unpack(vectors.pack([0.0, 0.0]))) == [0.0, 0.0]
    with pytest.raises(ValueError):
        vectors.pack([])
    with pytest.raises(ValueError):
        vectors.pack([float("nan"), 1.0])
    with pytest.raises(ValueError):
        vectors.unpack(b"\x00\x00\x00")


def test_little_endian_layout():
    assert vectors.pack([1.0]) == b"\x00\x00\x80\x3f"


def test_numpy_and_pure_python_agree(monkeypatch):
    pytest.importorskip("numpy")
    rng = random.Random(7)
    q = vectors.pack([rng.uniform(-1, 1) for _ in range(384)])
    rows = [vectors.pack([rng.uniform(-1, 1) for _ in range(384)]) for _ in range(50)]
    with_np = vectors.dots(q, rows)
    monkeypatch.setattr(vectors, "_numpy", lambda: None)
    pure = vectors.dots(q, rows)
    assert len(with_np) == len(pure) == 50
    for a, b in zip(with_np, pure):
        assert abs(a - b) <= 1e-6
    assert vectors.dots(q, [q])[0] == pytest.approx(1.0, abs=1e-6)


def test_dots_rejects_length_mismatch():
    with pytest.raises(ValueError):
        vectors.dots(vectors.pack([1, 0]), [vectors.pack([1, 0, 0])])
    assert vectors.dots(vectors.pack([1, 0]), []) == []
