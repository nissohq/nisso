"""Task 14: embedder interface, the api/none embedders, auto selection and background embedding.
The API is a loopback fake on port 0: no network."""

from __future__ import annotations

import json
import logging
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest

from nisso_memory import embedders as em
from nisso_memory import store as st
from nisso_memory.config import Config
from nisso_memory.provider import NissoMemoryProvider

KEY = "sk-test-SECRET-123456"


class Fake:
    """A fake OpenAI-compatible /embeddings endpoint. ``refuse`` models answer 404."""

    def __init__(self):
        self.requests: list[dict] = []
        self.refuse: set[str] = set()
        self.delay = 0.0
        fake = self

        class H(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                fake.requests.append({"path": self.path, "auth": self.headers.get("Authorization"), **body})
                if fake.delay:
                    time.sleep(fake.delay)
                if body["model"] in fake.refuse:
                    self.send_response(404)
                    self.end_headers()
                    self.wfile.write(b'{"error":{"message":"model not found"}}')
                    return
                dims = body.get("dimensions") or 8
                data = [{"index": i, "embedding": [1.0 + i] + [0.5] * (dims - 1)} for i in range(len(body["input"]))]
                out = json.dumps({"data": list(reversed(data))}).encode()
                try:
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(out)))
                    self.end_headers()
                    self.wfile.write(out)
                except (BrokenPipeError, ConnectionResetError):
                    pass  # the client timed out first (test_timeout_leaves_row_pending)

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), H)
        self.url = f"http://127.0.0.1:{self.server.server_port}/v1"
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def close(self):
        self.server.shutdown()
        self.server.server_close()


@pytest.fixture
def fake():
    f = Fake()
    yield f
    f.close()


@pytest.fixture
def s(hermes_home, clock):
    s = st.Store(st.db_path(hermes_home), now=clock, tz=clock.tz)
    yield s
    s.close()


def local_pack(tmp_path):
    d = tmp_path / "memory-local"
    (d / "model").mkdir(parents=True, exist_ok=True)
    (d / "model" / "model_int8.onnx").write_bytes(b"x")
    (d / "model" / "tokenizer.json").write_text("{}")
    return str(d)


def test_openai_selected_with_dimensions_512(fake):
    e = em.select(Config(embedder="api"), aux_runtime=lambda: ("https://api.openai.com/v1/", KEY), local_dir=None)
    assert isinstance(e, em.ApiEmbedder) and e.identity == "openai:text-embedding-3-small@512"
    assert e.base_url == "https://api.openai.com/v1" and e.kind == "api"
    # the same request shape against the fake
    f = em.ApiEmbedder(fake.url, KEY, "text-embedding-3-small", 512)
    vecs = f.embed(["a", "b"], "passage")
    req = fake.requests[0]
    assert req["path"] == "/v1/embeddings" and req["dimensions"] == 512 and req["input"] == ["a", "b"]
    assert req["auth"] == f"Bearer {KEY}" and len(vecs) == 2 and len(vecs[0]) == 512 * 4
    assert vecs[0] != vecs[1]  # answers re-ordered by index


def test_openrouter_bge_m3_then_fallback_on_404(fake, s):
    e = em.api_for("https://openrouter.ai/api/v1", KEY, meta_get=s.meta_get, meta_set=s.meta_set)
    assert isinstance(e, em.OpenRouterEmbedder) and e.identity == "openrouter:baai/bge-m3@1024"
    e = em.OpenRouterEmbedder(fake.url, KEY, persist=lambda m: s.meta_set(em.OPENROUTER_META_KEY, m))
    assert e.embed(["x"], "passage") and fake.requests[-1]["model"] == "baai/bge-m3"
    assert "dimensions" not in fake.requests[-1]
    fake.refuse.add("baai/bge-m3")
    out = e.embed(["y"], "passage")
    assert out and fake.requests[-1]["model"] == "openai/text-embedding-3-small"
    assert fake.requests[-1]["dimensions"] == 512
    assert e.identity == "openrouter:openai/text-embedding-3-small@512"
    assert s.meta_get(em.OPENROUTER_META_KEY) == "openai/text-embedding-3-small"
    again = em.api_for("https://openrouter.ai/api/v1", KEY, meta_get=s.meta_get)
    assert again.identity == "openrouter:openai/text-embedding-3-small@512"  # remembered across restarts


def test_anthropic_selects_local_if_dir_else_none(tmp_path):
    rt = lambda: ("https://api.anthropic.com/v1", KEY)  # noqa: E731
    assert em.select(Config(), aux_runtime=rt, local_dir=None).identity == "none"
    assert em.select(Config(), aux_runtime=rt, local_dir=str(tmp_path / "missing")).identity == "none"
    e = em.select(Config(), aux_runtime=rt, local_dir=local_pack(tmp_path))
    assert e.kind == "local" and e.identity == "local:multilingual-e5-small-int8@384"
    assert em.select(Config(embedder="api"), aux_runtime=rt, local_dir=local_pack(tmp_path)).identity == "none"
    assert em.select(Config(embedder="none"), aux_runtime=lambda: ("https://api.openai.com/v1", KEY),
                     local_dir=None).identity == "none"
    assert em.select(Config(embedder="local"), aux_runtime=lambda: ("https://api.openai.com/v1", KEY),
                     local_dir=local_pack(tmp_path)).kind == "local"

    def broken():
        raise ImportError("no engine")
    assert em.select(Config(), aux_runtime=broken, local_dir=None).identity == "none"
    assert em.select(Config(embedder="api"), aux_runtime=broken, local_dir=None).identity == "none"


def test_auto_never_uses_an_embeddings_api(tmp_path):
    """Owner decision 2026-12-11: no metered API by default, even with an OpenAI/OpenRouter key."""
    calls = []

    def rt():
        calls.append(1)
        return ("https://api.openai.com/v1", KEY)
    assert em.select(Config(), aux_runtime=rt, local_dir=None).identity == "none"
    e = em.select(Config(), aux_runtime=lambda: ("https://openrouter.ai/api/v1", KEY), local_dir=local_pack(tmp_path))
    assert e.kind == "local"
    assert calls == []
    assert em.select(Config(embedder="api"), aux_runtime=rt, local_dir=None).kind == "api"
    assert em.api_for("https://api.openai.com/v1", None) is None


def test_none_returns_none():
    assert em.NoneEmbedder().embed(["a"], "query") is None


def _wait(cond, timeout=3.0):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        if cond():
            return True
        time.sleep(0.01)
    return cond()


def test_queue_embeds_after_save_without_blocking(fake, hermes_home, clock):
    fake.delay = 0.3
    p = NissoMemoryProvider(now=clock, embedder=em.ApiEmbedder(fake.url, KEY, "text-embedding-3-small", 512))
    p.initialize("s", hermes_home=str(hermes_home))
    try:
        t = time.perf_counter()
        r = json.loads(p.handle_tool_call("memory_save", {"content": "A kovász hűtőben pihen éjszakára.",
                                                          "keywords": "kovász"}))
        assert time.perf_counter() - t < 0.1 and r["ok"]
        assert _wait(lambda: p.store.get(r["id"])["embedding_model"] == "openai:text-embedding-3-small@512")
        assert fake.requests[0]["input"] == ["A kovász hűtőben pihen éjszakára. kovász"]
        found = json.loads(p.handle_tool_call("memory_search", {"query": "kovász"}))
        assert found["match"] == "hybrid"
    finally:
        p.shutdown()


def test_race_guard_skips_changed_row(s):
    i = s.insert("a", "eredeti szöveg")

    class Changing:
        identity, kind = "fake:x@2", "api"

        def embed(self, texts, kind):
            s.update(i, content="közben megváltozott")
            return [em.vectors.pack([1.0, 0.0]) for _ in texts]
    assert em.embed_rows(s, Changing(), [i]) == (0, 1)
    assert s.get(i)["embedding"] is None


def test_timeout_leaves_row_pending(fake, s):
    fake.delay = 0.5
    i = s.insert("a", "lassú válasz")
    q = em.EmbedQueue(s, em.ApiEmbedder(fake.url, KEY, "m", 4, timeout=0.1))
    q.put(i)
    q.join(3)
    assert q.failed == 1 and s.get(i)["embedding"] is None


def test_api_key_never_logged(fake, s, caplog):
    fake.refuse.add("m")
    i = s.insert("a", "valami")
    q = em.EmbedQueue(s, em.ApiEmbedder(fake.url, KEY, "m", 4))
    with caplog.at_level(logging.DEBUG):
        q.put(i)
        q.join(3)
        with pytest.raises(em.EmbedderError) as ei:
            em.ApiEmbedder(fake.url, KEY, "m", 4).embed(["x"], "query")
    assert q.failed == 1
    assert KEY not in caplog.text and KEY not in str(ei.value) and KEY not in repr(ei.value)
    assert KEY not in repr(em.ApiEmbedder(fake.url, KEY, "m", 4))
    assert KEY not in repr(em.OpenRouterEmbedder(fake.url, KEY))
