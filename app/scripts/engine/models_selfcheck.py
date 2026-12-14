"""Build-time check of the models bundled in a memory pack (build-pack.sh; kit-independent).

Run with the pack's own Python in isolated mode, OFFLINE (HF_HUB_OFFLINE=1, TRANSFORMERS_OFFLINE=1, a dead
HTTPS_PROXY) and with HF_HUB_CACHE / TIKTOKEN_CACHE_DIR pointing into the pack. It loads every bundled model the way
hindsight-api 0.9.1 does (engine/embeddings.py OnnxEmbeddings.initialize, engine/cross_encoder.py
FlashRankCrossEncoder.initialize, engine/token_encoding.py), without importing Hindsight itself, and prints one line
per model. Any download attempt fails (offline + dead proxy), so success proves the pack is self-sufficient.

  python3 -I models_selfcheck.py <models_dir>
"""
import os
import sys

models = sys.argv[1]

import numpy as np
import onnxruntime as ort
from huggingface_hub import snapshot_download
from transformers import AutoTokenizer

# Embeddings: hindsight config.py:960-961 defaults, embeddings.py:361-388.
mid, onnx_file = "intfloat/multilingual-e5-small", "onnx/model.onnx"
snap = snapshot_download(repo_id=mid, allow_patterns=[onnx_file, f"{onnx_file}_data"])
assert snap.startswith(os.path.join(models, "hf-hub")), snap
tok = AutoTokenizer.from_pretrained(mid)
sess = ort.InferenceSession(os.path.join(snap, onnx_file), providers=["CPUExecutionProvider"])
enc = tok(["query: hello", "passage: hi"], padding=True, truncation=True, max_length=512, return_tensors="np")
names = {i.name for i in sess.get_inputs()}
feed = {k: v for k, v in enc.items() if k in names}
if "token_type_ids" in names and "token_type_ids" not in feed:
    feed["token_type_ids"] = np.zeros_like(enc["input_ids"])
out = sess.run(None, feed)[0]
assert out.shape[-1] == 384, out.shape
print(f"embeddings ok: {mid} dim {out.shape[-1]}")

# Reranker: hindsight config.py:1079 default model, flashrank Ranker(cache_dir=...).
from flashrank import Ranker, RerankRequest

r = Ranker(model_name="ms-marco-MiniLM-L-12-v2", max_length=512, cache_dir=os.path.join(models, "flashrank"))
ranked = r.rerank(RerankRequest(query="capital of France", passages=[
    {"id": 0, "text": "Berlin is the capital of Germany."},
    {"id": 1, "text": "Paris is the capital and largest city of France."}]))
assert ranked[0]["id"] == 1, ranked
print(f"reranker ok: top-1 score {float(ranked[0]['score']):.4f}")

# tiktoken cl100k_base (TIKTOKEN_CACHE_DIR).
import tiktoken

n = len(tiktoken.get_encoding("cl100k_base").encode("hello world"))
assert n == 2, n
print("tiktoken ok: cl100k_base")
