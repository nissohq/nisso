"""Task 15: the local multilingual-e5 ONNX embedder (fakes; the real model only when present)."""

from __future__ import annotations

import importlib.util
import math
import os
from pathlib import Path

import numpy as np
import pytest

from nisso_memory import embedders as em
from nisso_memory.config import Config
from nisso_memory.vectors import dots, unpack


class Enc:
    def __init__(self, ids):
        self.ids = ids
        self.attention_mask = [1] * len(ids)


class FakeTokenizer:
    def __init__(self):
        self.inputs: list[str] = []

    def encode_batch(self, texts):
        self.inputs += texts
        return [Enc(list(range(1, 2 + (len(t) % 3)))) for t in texts]


class In:
    def __init__(self, name):
        self.name = name


class FakeSession:
    """Hidden states: token t of row r is [r+1, t, 0]; padded tokens are huge (must be masked out)."""

    def __init__(self, with_token_types=True):
        self.feeds = []
        self.with_token_types = with_token_types

    def get_inputs(self):
        names = ["input_ids", "attention_mask"] + (["token_type_ids"] if self.with_token_types else [])
        return [In(n) for n in names]

    def run(self, _out, feeds):
        self.feeds.append(feeds)
        ids, mask = feeds["input_ids"], feeds["attention_mask"]
        b, t = ids.shape
        h = np.zeros((b, t, 3), dtype=np.float32)
        for r in range(b):
            for k in range(t):
                h[r, k] = [r + 1, k, 0] if mask[r, k] else [1e6, 1e6, 1e6]
        return [h]


def test_prefixes_applied(tmp_path):
    tok = FakeTokenizer()
    e = em.LocalE5Embedder(str(tmp_path), session=FakeSession(), tokenizer=tok)
    e.embed(["mi a liszt ára"], "query")
    e.embed(["A liszt ára 300 Ft."], "passage")
    assert tok.inputs == ["query: mi a liszt ára", "passage: A liszt ára 300 Ft."]


def test_mean_pool_and_normalise(tmp_path):
    sess = FakeSession()
    tok = FakeTokenizer()
    e = em.LocalE5Embedder(str(tmp_path), session=sess, tokenizer=tok)
    texts = ["a", "bb", "ccc"]  # token counts 2, 3, 1 (len % 3 + 1)
    out = e.embed(texts, "passage")
    assert len(out) == 3 and "token_type_ids" in sess.feeds[0]
    for r, (t, b) in enumerate(zip(tok.inputs, out)):
        n = len(t) % 3 + 1
        want = np.array([r + 1, sum(range(n)) / n, 0.0])
        want /= np.linalg.norm(want)
        got = np.array(list(unpack(b)))
        assert np.allclose(got, want, atol=1e-6)  # padding (1e6) did not leak in
        assert math.isclose(float(np.linalg.norm(got)), 1.0, rel_tol=1e-6)
    no_tt = FakeSession(with_token_types=False)
    em.LocalE5Embedder(str(tmp_path), session=no_tt, tokenizer=FakeTokenizer()).embed(["x"], "query")
    assert "token_type_ids" not in no_tt.feeds[0]


def test_chunks_of_16(tmp_path):
    sess = FakeSession()
    out = em.LocalE5Embedder(str(tmp_path), session=sess, tokenizer=FakeTokenizer()).embed(["x"] * 40, "passage")
    assert len(out) == 40 and [f["input_ids"].shape[0] for f in sess.feeds] == [16, 16, 8]


def test_local_dir_missing_falls_back_to_none(tmp_path):
    assert em.select(Config(embedder="local"), aux_runtime=None, local_dir=str(tmp_path / "nope")).identity == "none"
    (tmp_path / "half" / "model").mkdir(parents=True)
    (tmp_path / "half" / "model" / "model_int8.onnx").write_bytes(b"x")  # no tokenizer.json
    assert em.select(Config(), aux_runtime=None, local_dir=str(tmp_path / "half")).identity == "none"


def test_broken_pack_raises_embedder_error(tmp_path, monkeypatch):
    import builtins

    real = builtins.__import__

    def no_ort(name, *a, **kw):
        if name == "onnxruntime":
            raise ImportError("missing")
        return real(name, *a, **kw)
    monkeypatch.setattr(builtins, "__import__", no_ort)
    with pytest.raises(em.EmbedderError):
        em.LocalE5Embedder(str(tmp_path)).embed(["x"], "query")


REAL_DIR = os.environ.get("NISSO_MEMORY_LOCAL_DIR")
HAVE_ORT = importlib.util.find_spec("onnxruntime") is not None and importlib.util.find_spec("tokenizers") is not None


@pytest.mark.skipif(not (REAL_DIR and em.local_dir_valid(REAL_DIR) and HAVE_ORT),
                    reason="LOCAL_E5_MODEL_ABSENT: set NISSO_MEMORY_LOCAL_DIR to a memory-local dir and run with "
                           "onnxruntime + tokenizers to exercise the real e5-small model")
def test_real_model_separates_hungarian():
    e = em.LocalE5Embedder(str(Path(REAL_DIR)))
    q = e.embed(["mennyibe kerül a kovászos kenyér?"], "query")[0]
    p = e.embed(["A kovászos kenyér ára 1400 forint.", "Anna kedden a pultnál dolgozik."], "passage")
    assert len(q) == 384 * 4
    s = dots(q, p)
    assert s[0] > s[1]
