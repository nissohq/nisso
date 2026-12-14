"""Embedding vectors as float32 little-endian BLOBs, L2-normalised at write.

Cosine similarity of two stored vectors is then their dot product. numpy is used when it is
importable; a pure-Python path gives the same results (within float32 rounding) without it.
"""

from __future__ import annotations

import math
import struct
import sys
from array import array
from typing import Sequence


def _numpy():
    """numpy, or None when it is not importable (the pure-Python path takes over)."""
    try:
        import numpy  # noqa: PLC0415 - optional dependency
    except ImportError:
        return None
    return numpy


def pack(vec: Sequence[float]) -> bytes:
    """float32 little-endian, L2-normalised. A zero vector is stored as is."""
    vals = [float(x) for x in vec]
    if not vals:
        raise ValueError("empty vector")
    if any(math.isnan(x) or math.isinf(x) for x in vals):
        raise ValueError("vector holds NaN or Inf")
    norm = math.sqrt(sum(x * x for x in vals))
    if norm > 0:
        vals = [x / norm for x in vals]
    return struct.pack(f"<{len(vals)}f", *vals)


def unpack(b: bytes) -> array:
    """The BLOB as ``array('f')`` (native order corrected to little-endian)."""
    if len(b) % 4:
        raise ValueError("vector blob length is not a multiple of 4")
    a = array("f")
    a.frombytes(b)
    if sys.byteorder != "little":
        a.byteswap()
    return a


def dim(b: bytes) -> int:
    return len(b) // 4


def dots(query: bytes, rows: list[bytes]) -> list[float]:
    """Dot product of ``query`` with each row (all the same length; cosine for normalised vectors)."""
    if not rows:
        return []
    for r in rows:
        if len(r) != len(query):
            raise ValueError("vector length mismatch")
    np = _numpy()
    if np is not None:
        q = np.frombuffer(query, dtype="<f4").astype(np.float64)
        m = np.frombuffer(b"".join(rows), dtype="<f4").astype(np.float64).reshape(len(rows), -1)
        return [float(x) for x in m @ q]
    qa = unpack(query)
    out = []
    for r in rows:
        ra = unpack(r)
        out.append(math.fsum(x * y for x, y in zip(qa, ra)))
    return out
