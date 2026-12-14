"""Per-embedder search and recall parameters from ``calibration.json`` (written by
eval/calibrate.py). An identity with no entry gets Marveen's floor, weights 1/1 and a lexical-only
auto-inject gate: the vector branch never decides an injection until it was measured.

Standalone: imports nothing from the engine.
"""

from __future__ import annotations

import json
import logging
from functools import lru_cache
from pathlib import Path

from .recall import Gate
from .search import FloorParams

logger = logging.getLogger(__name__)

CALIBRATION_FILE = Path(__file__).resolve().parent / "calibration.json"


@lru_cache(maxsize=4)
def _load(path: str, mtime_ns: int) -> dict:
    try:
        data = json.loads(Path(path).read_text(encoding="utf-8"))
    except (OSError, ValueError) as e:
        logger.warning("nisso_memory calibration unreadable (%s); using uncalibrated defaults", type(e).__name__)
        return {}
    return data if isinstance(data, dict) else {}


def load(path: Path = CALIBRATION_FILE) -> dict:
    try:
        mtime = path.stat().st_mtime_ns
    except OSError:
        return {}
    return _load(str(path), mtime)


def entry(identity: str | None, path: Path = CALIBRATION_FILE) -> dict | None:
    ids = load(path).get("identities")
    e = ids.get(identity or "none") if isinstance(ids, dict) else None
    return e if isinstance(e, dict) else None


def _num(e: dict, key: str, default: float, lo: float, hi: float) -> float:
    v = e.get(key, default)
    return float(v) if isinstance(v, (int, float)) and not isinstance(v, bool) and lo <= v <= hi else default


def params_for(identity: str | None, path: Path = CALIBRATION_FILE) -> tuple[FloorParams, Gate, tuple[float, float]]:
    """(vector floor, auto-inject gate, (w_fts, w_vec)) for an embedder identity."""
    e = entry(identity, path)
    if e is None:
        return FloorParams(), Gate(require_both=False), (1.0, 1.0)
    d_floor, d_gate = FloorParams(), Gate()
    floor = FloorParams(margin=_num(e, "margin", d_floor.margin, 0.0, 1.0),
                        small_corpus_min=_num(e, "small_corpus_min", d_floor.small_corpus_min, 0.0, 1.0))
    gate = Gate(lexical_floor=_num(e, "lexical_floor", d_gate.lexical_floor, 0.0, 1.0),
                require_both=bool(e.get("require_both", False)) and (identity or "none") != "none")
    return floor, gate, (_num(e, "w_fts", 1.0, 0.0, 10.0), _num(e, "w_vec", 1.0, 0.0, 10.0))
