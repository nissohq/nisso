"""The LLM bridge: an OpenAI-compatible loopback server in front of the engine's auxiliary client (fake backend here)."""

from __future__ import annotations

import http.client
import json
import logging
import os
import stat
import subprocess
import sys
import threading
from pathlib import Path
from types import SimpleNamespace

import pytest

from nisso_memory import llm_bridge as lb

TOKEN = "t" * 64
PKG = Path(__file__).resolve().parents[1] / "plugins" / "nisso_memory"


class StatusError(Exception):
    """Shaped like the openai/anthropic SDKs' APIStatusError: status_code plus a response with headers."""

    def __init__(self, status: int, msg: str = "upstream failed", headers: dict | None = None):
        super().__init__(msg)
        self.status_code = status
        self.response = SimpleNamespace(status_code=status, headers=headers or {})


def reply(content: str | None = "ok", tool_calls=None, finish: str | None = "stop", usage=(3, 2)):
    msg = SimpleNamespace(role="assistant", content=content, tool_calls=tool_calls)
    u = SimpleNamespace(prompt_tokens=usage[0], completion_tokens=usage[1], total_tokens=sum(usage)) if usage else None
    return SimpleNamespace(choices=[SimpleNamespace(index=0, message=msg, finish_reason=finish)], model="real-model", usage=u)


class FakeBackend:
    def __init__(self, kind: str = "openai"):
        self._kind = kind
        self.calls: list[dict] = []
        self.cancels: list = []
        self.replies: list = []

    def kind(self) -> str:
        return self._kind

    def complete(self, cancel=None, **kw):
        self.calls.append(kw)
        self.cancels.append(cancel)
        r = self.replies.pop(0) if self.replies else reply()
        if callable(r) and not isinstance(r, Exception):
            r = r()
        if isinstance(r, Exception):
            raise r
        return r


@pytest.fixture
def bridge():
    servers = []

    def make(kind: str = "openai", **opts):
        be = FakeBackend(kind)
        srv = lb.make_server(0, TOKEN, be, **opts)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        servers.append(srv)
        return srv, be

    yield make
    for s in servers:
        s.shutdown()
        s.server_close()


def req(srv, method: str, path: str, body=None, token: str | None = TOKEN, raw: bytes | None = None):
    c = http.client.HTTPConnection("127.0.0.1", srv.server_address[1], timeout=10)
    headers = {"Content-Type": "application/json"}
    if token is not None:
        headers["Authorization"] = f"Bearer {token}"
    data = raw if raw is not None else (json.dumps(body).encode() if body is not None else None)
    c.request(method, path, body=data, headers=headers)
    r = c.getresponse()
    text = r.read()
    c.close()
    return r.status, (json.loads(text) if text else None), dict(r.getheaders())


CHAT = "/v1/chat/completions"
MSGS = [{"role": "system", "content": "You extract facts."}, {"role": "user", "content": "Anna likes tea."}]


# -- auth and binding ------------------------------------------------------------------------------------


def test_binds_loopback_only(bridge):
    srv, _ = bridge()
    assert srv.server_address[0] == "127.0.0.1"
    assert "--host" not in lb.parser().format_help()


def test_auth_required(bridge):
    srv, be = bridge()
    assert req(srv, "GET", "/v1/models", token=None)[0] == 401
    assert req(srv, "GET", "/v1/models", token="x" * 64)[0] == 401
    st, body, _ = req(srv, "POST", CHAT, {"messages": MSGS}, token="wrong")
    assert st == 401 and body["error"]["type"] == "authentication_error"
    assert be.calls == []


def test_models_lists_one(bridge):
    srv, _ = bridge()
    st, body, _ = req(srv, "GET", "/v1/models")
    assert st == 200
    assert [m["id"] for m in body["data"]] == [lb.MODEL_ID]


def test_unknown_path_404(bridge):
    srv, _ = bridge()
    assert req(srv, "GET", "/v1/nothing")[0] == 404
    assert req(srv, "POST", "/v1/embeddings", {"input": "x"})[0] == 404


def test_make_server_refuses_short_token():
    with pytest.raises(ValueError):
        lb.make_server(0, "short", FakeBackend())


# -- passthrough -----------------------------------------------------------------------------------------


TOOLS = [
    {"type": "function", "function": {"name": "recall", "description": "r", "parameters": {"type": "object"}}},
    {"type": "function", "function": {"name": "done", "description": "d", "parameters": {"type": "object"}}},
]
SCHEMA_RF = {"type": "json_schema", "json_schema": {"name": "response", "strict": True,
                                                    "schema": {"type": "object", "properties": {"facts": {"type": "array"}}}}}


def test_openai_passthrough(bridge):
    srv, be = bridge("openai")
    st, body, _ = req(srv, "POST", CHAT, {"model": "whatever", "messages": MSGS, "temperature": 0.1, "max_tokens": 500,
                                          "tools": TOOLS, "tool_choice": "required", "response_format": SCHEMA_RF,
                                          "seed": 4, "user": "bank"})
    assert st == 200
    kw = be.calls[0]
    assert kw["messages"] == MSGS
    assert kw["temperature"] == 0.1 and kw["max_tokens"] == 500
    assert kw["tools"] == TOOLS
    assert kw["extra_body"] == {"response_format": SCHEMA_RF, "tool_choice": "required"}
    assert body["model"] == lb.MODEL_ID
    assert body["choices"][0]["message"] == {"role": "assistant", "content": "ok"}
    assert body["choices"][0]["finish_reason"] == "stop"
    assert body["usage"] == {"prompt_tokens": 3, "completion_tokens": 2, "total_tokens": 5}


def test_max_completion_tokens_and_named_tool_choice(bridge):
    srv, be = bridge("openai")
    named = {"type": "function", "function": {"name": "done"}}
    req(srv, "POST", CHAT, {"messages": MSGS, "max_completion_tokens": 64, "tools": TOOLS, "tool_choice": named})
    kw = be.calls[0]
    assert kw["max_tokens"] == 64
    assert [t["function"]["name"] for t in kw["tools"]] == ["done"]
    assert kw["extra_body"] == {"tool_choice": named}


def test_tool_choice_none_drops_tools(bridge):
    srv, be = bridge("anthropic")
    req(srv, "POST", CHAT, {"messages": MSGS, "tools": TOOLS, "tool_choice": "none"})
    assert be.calls[0]["tools"] is None
    assert "extra_body" not in be.calls[0]


def test_anthropic_native_tool_choice(bridge):
    srv, be = bridge("anthropic")
    req(srv, "POST", CHAT, {"messages": MSGS, "tools": TOOLS, "tool_choice": "required", "response_format": SCHEMA_RF})
    kw = be.calls[0]
    # The Anthropic adapter translates response_format itself; tool_choice goes in Anthropic's own shape.
    assert kw["extra_body"] == {"response_format": SCHEMA_RF, "tool_choice": {"type": "any"}}
    req(srv, "POST", CHAT, {"messages": MSGS, "tools": TOOLS, "tool_choice": "auto"})
    assert "extra_body" not in be.calls[1]


def test_prompt_kind_degrades_response_format_and_tool_choice(bridge):
    srv, be = bridge("prompt")  # Codex Responses / Bedrock: the adapter drops both fields
    req(srv, "POST", CHAT, {"messages": MSGS, "tools": TOOLS, "tool_choice": "required", "response_format": SCHEMA_RF})
    kw = be.calls[0]
    assert "extra_body" not in kw
    sys_msg = kw["messages"][0]
    assert sys_msg["role"] == "system" and sys_msg["content"].startswith("You extract facts.")
    assert '"facts"' in sys_msg["content"] and "JSON" in sys_msg["content"]
    assert "calling one of the provided tools" in sys_msg["content"]
    assert kw["messages"][1:] == MSGS[1:]
    assert MSGS[0]["content"] == "You extract facts."  # the request's own list is not mutated


def test_prompt_kind_without_system_message_inserts_one(bridge):
    srv, be = bridge("prompt")
    req(srv, "POST", CHAT, {"messages": [{"role": "user", "content": "hi"}], "response_format": {"type": "json_object"}})
    msgs = be.calls[0]["messages"]
    assert msgs[0]["role"] == "system" and "JSON object" in msgs[0]["content"]
    assert msgs[1] == {"role": "user", "content": "hi"}


def test_tool_calls_are_returned_in_openai_shape(bridge):
    srv, be = bridge("anthropic")
    calls = [SimpleNamespace(id="toolu_1", type="function", function=SimpleNamespace(name="recall", arguments='{"q": "tea"}')),
             SimpleNamespace(id=None, function=SimpleNamespace(name="done", arguments={"answer": 1}))]
    be.replies.append(reply(content=None, tool_calls=calls, finish=None))
    st, body, _ = req(srv, "POST", CHAT, {"messages": MSGS, "tools": TOOLS})
    assert st == 200
    ch = body["choices"][0]
    assert ch["finish_reason"] == "tool_calls"
    assert ch["message"]["content"] is None
    assert ch["message"]["tool_calls"] == [
        {"id": "toolu_1", "type": "function", "function": {"name": "recall", "arguments": '{"q": "tea"}'}},
        {"id": "call_1", "type": "function", "function": {"name": "done", "arguments": '{"answer": 1}'}},
    ]


def test_dict_shaped_response(bridge):
    srv, be = bridge()
    be.replies.append({"choices": [{"message": {"content": "x"}, "finish_reason": "end_turn"}]})
    st, body, _ = req(srv, "POST", CHAT, {"messages": MSGS})
    assert st == 200 and body["choices"][0]["message"]["content"] == "x"
    assert body["choices"][0]["finish_reason"] == "stop"


# -- degrade path ----------------------------------------------------------------------------------------


def test_rejected_response_format_degrades_once(bridge):
    srv, be = bridge("openai")
    be.replies.append(StatusError(400, "Invalid parameter: response_format json_schema is not supported by this model"))
    be.replies.append(reply('{"facts": []}'))
    st, body, _ = req(srv, "POST", CHAT, {"messages": MSGS, "response_format": SCHEMA_RF})
    assert st == 200 and body["choices"][0]["message"]["content"] == '{"facts": []}'
    assert len(be.calls) == 2
    assert be.calls[0]["extra_body"] == {"response_format": SCHEMA_RF}
    second = be.calls[1]
    assert "response_format" not in (second.get("extra_body") or {})
    assert '"facts"' in second["messages"][0]["content"]


def test_other_400_is_not_retried(bridge):
    srv, be = bridge("openai")
    be.replies.append(StatusError(400, "messages: too long"))
    st, body, _ = req(srv, "POST", CHAT, {"messages": MSGS, "response_format": SCHEMA_RF})
    assert st == 400 and body["error"]["type"] == "invalid_request_error"
    assert len(be.calls) == 1


# -- errors ----------------------------------------------------------------------------------------------


def test_429_stays_429_with_retry_after(bridge):
    srv, be = bridge()
    be.replies.append(StatusError(429, "rate limited", headers={"retry-after": "7"}))
    st, body, headers = req(srv, "POST", CHAT, {"messages": MSGS})
    assert st == 429 and body["error"]["type"] == "rate_limit_error"
    assert headers.get("Retry-After") == "7"


@pytest.mark.parametrize("exc,status", [
    (StatusError(401), 502),  # never a 401: Hindsight would take it for a wrong bridge key and stop retrying
    (StatusError(403), 502),
    (StatusError(500), 502),
    (StatusError(529), 503),
    (StatusError(503), 503),
    (TimeoutError("slow"), 504),
    (RuntimeError("boom"), 502),
])
def test_error_mapping(bridge, exc, status):
    srv, be = bridge()
    be.replies.append(exc)
    st, body, _ = req(srv, "POST", CHAT, {"messages": MSGS})
    assert st == status
    assert set(body["error"]) >= {"message", "type", "code"}


def test_wrapped_status_error_is_found():
    try:
        try:
            raise StatusError(429)
        except StatusError as inner:
            raise RuntimeError("aux failed") from inner
    except RuntimeError as e:
        assert lb.map_error(e)[0] == 429


def test_no_provider_is_503(bridge):
    srv, _ = bridge("none")
    st, body, _ = req(srv, "POST", CHAT, {"messages": MSGS})
    assert st == 503 and body["error"]["code"] == "no_auxiliary_provider"


def test_stream_is_refused(bridge):
    srv, be = bridge()
    st, body, _ = req(srv, "POST", CHAT, {"messages": MSGS, "stream": True})
    assert st == 400 and body["error"]["param"] == "stream"
    assert be.calls == []


@pytest.mark.parametrize("payload", [b"not json", b"[]", json.dumps({"messages": "x"}).encode(),
                                     json.dumps({"messages": []}).encode(), json.dumps({"messages": [1]}).encode()])
def test_bad_requests(bridge, payload):
    srv, be = bridge()
    assert req(srv, "POST", CHAT, raw=payload)[0] == 400
    assert be.calls == []


def test_body_too_large(bridge, monkeypatch):
    monkeypatch.setattr(lb, "MAX_BODY", 100)
    srv, be = bridge()
    st, _, _ = req(srv, "POST", CHAT, {"messages": [{"role": "user", "content": "x" * 200}]})
    assert st == 413 and be.calls == []


# -- logging ---------------------------------------------------------------------------------------------


def test_logs_hold_neither_token_nor_prompt(bridge, caplog):
    caplog.set_level(logging.DEBUG)
    srv, be = bridge()
    secret = "the-secret-prompt-text"
    be.replies.append(StatusError(500, f"upstream echoed {secret}"))
    req(srv, "POST", CHAT, {"messages": [{"role": "user", "content": secret}]})
    req(srv, "POST", CHAT, {"messages": [{"role": "user", "content": secret}]})
    req(srv, "GET", "/v1/models", token="bad-token-value")
    text = caplog.text
    assert "/v1/chat/completions" in text  # it does log requests
    assert TOKEN not in text and "bad-token-value" not in text and secret not in text


def test_error_body_does_not_echo_upstream_text(bridge):
    srv, be = bridge()
    be.replies.append(StatusError(500, "upstream echoed the-prompt"))
    _, body, _ = req(srv, "POST", CHAT, {"messages": MSGS})
    assert "the-prompt" not in json.dumps(body)


# -- token sources and CLI -------------------------------------------------------------------------------


def test_token_from_env_is_removed(monkeypatch):
    monkeypatch.setenv(lb.TOKEN_ENV, TOKEN)
    assert lb.read_token(None) == TOKEN
    assert lb.TOKEN_ENV not in os.environ


def test_token_file_must_be_private(tmp_path):
    f = tmp_path / "tok"
    f.write_text(TOKEN + "\n")
    f.chmod(0o600)
    assert lb.read_token(str(f)) == TOKEN
    f.chmod(0o644)
    with pytest.raises(ValueError):
        lb.read_token(str(f))
    assert stat.S_IMODE(f.stat().st_mode) == 0o644


def test_cli_without_token_fails_without_listening():
    env = {k: v for k, v in os.environ.items() if k != lb.TOKEN_ENV}
    p = subprocess.run([sys.executable, "-I", str(PKG / "__main__.py"), "bridge", "--port", "0"], env=env,
                       capture_output=True, text=True, timeout=30)
    assert p.returncode == 2
    assert "token" in p.stderr


def test_cli_serves_with_env_token():
    env = {**os.environ, lb.TOKEN_ENV: TOKEN}
    p = subprocess.Popen([sys.executable, "-I", str(PKG / "__main__.py"), "bridge", "--port", "0"], env=env,
                         stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    try:
        line = json.loads(p.stdout.readline())
        assert line["ok"] is True and line["host"] == "127.0.0.1"
        srv = SimpleNamespace(server_address=("127.0.0.1", line["port"]))
        assert req(srv, "GET", "/v1/models")[0] == 200
        assert req(srv, "GET", "/v1/models", token=None)[0] == 401
    finally:
        p.terminate()
        p.wait(timeout=10)
    assert TOKEN not in p.stderr.read()


def test_adapter_kind():
    class AnthropicAuxiliaryClient: ...
    class CodexAuxiliaryClient: ...
    class BedrockAuxiliaryClient: ...
    class OpenAI: ...
    assert lb.adapter_kind(None) == "none"
    assert lb.adapter_kind(AnthropicAuxiliaryClient()) == "anthropic"
    assert lb.adapter_kind(CodexAuxiliaryClient()) == "prompt"
    assert lb.adapter_kind(BedrockAuxiliaryClient()) == "prompt"
    assert lb.adapter_kind(OpenAI()) == "openai"


# -- deadline, concurrency, Retry-After (review fixes) ---------------------------------------------------


def test_total_deadline_answers_504_and_cancels(bridge):
    release = threading.Event()
    srv, be = bridge(deadline=0.3, max_concurrent=1, queue_wait=0.1)
    be.replies.append(lambda: (release.wait(10), reply())[1])
    st, body, _ = req(srv, "POST", CHAT, {"messages": MSGS})
    assert st == 504 and body["error"]["code"] == "bridge_deadline"
    assert be.cancels[0].is_set()
    # The orphaned upstream call still holds its slot: no new call starts beside it.
    st, body, headers = req(srv, "POST", CHAT, {"messages": MSGS})
    assert st == 429 and body["error"]["code"] == "bridge_busy" and headers.get("Retry-After")
    assert len(be.calls) == 1
    release.set()
    for _ in range(50):
        if req(srv, "POST", CHAT, {"messages": MSGS})[0] == 200:
            break
        threading.Event().wait(0.05)
    else:
        raise AssertionError("the slot was never released")


def test_concurrency_cap(bridge):
    release = threading.Event()
    srv, be = bridge(max_concurrent=2, queue_wait=0.2)
    for _ in range(2):
        be.replies.append(lambda: (release.wait(10), reply())[1])
    results = []
    ts = [threading.Thread(target=lambda: results.append(req(srv, "POST", CHAT, {"messages": MSGS})[0])) for _ in range(2)]
    for t in ts:
        t.start()
    for _ in range(100):
        if len(be.calls) == 2:
            break
        threading.Event().wait(0.02)
    st, _, headers = req(srv, "POST", CHAT, {"messages": MSGS})
    assert st == 429 and headers.get("Retry-After") == lb.BUSY_RETRY_AFTER
    release.set()
    for t in ts:
        t.join(10)
    assert results == [200, 200]


def test_defaults_fit_inside_hindsights_timeout():
    # hindsight.env sets HINDSIGHT_API_LLM_TIMEOUT=150 (builtin-config.ts): the bridge answers well before it.
    assert lb.CALL_TIMEOUT < lb.TOTAL_DEADLINE <= 120
    assert lb.MAX_CONCURRENT == 4
    assert "--max-concurrent" in lb.parser().format_help()


def test_retry_after_http_date_passes_through(bridge):
    srv, be = bridge()
    date = "Wed, 21 Oct 2026 07:28:00 GMT"
    be.replies.append(StatusError(429, "slow down", headers={"retry-after": date}))
    st, _, headers = req(srv, "POST", CHAT, {"messages": MSGS})
    assert st == 429 and headers.get("Retry-After") == date
    be.replies.append(StatusError(429, "slow down", headers={"retry-after": "soon\r\nX-Evil: 1"}))
    st, _, headers = req(srv, "POST", CHAT, {"messages": MSGS})
    assert st == 429 and "Retry-After" not in headers and "X-Evil" not in headers


def test_engine_backend_runs_under_cancel_and_deadline(monkeypatch):
    import contextlib
    import types

    seen = {}

    @contextlib.contextmanager
    def protection(active=True, cancel_check=None, cancel_event=None):
        seen["protection"] = (active, cancel_event)
        yield

    @contextlib.contextmanager
    def deadline(value):
        seen["deadline"] = value
        yield

    def call_llm(task=None, **kw):
        seen["task"], seen["kw"] = task, kw
        return reply()

    mod = types.ModuleType("agent.auxiliary_client")
    mod.call_llm, mod.aux_interrupt_protection, mod.aux_stream_deadline = call_llm, protection, deadline
    monkeypatch.setitem(sys.modules, "agent.auxiliary_client", mod)
    ev = threading.Event()
    lb.EngineAux().complete(cancel=ev, messages=MSGS, timeout=5)
    assert seen["task"] == lb.TASK and seen["kw"] == {"messages": MSGS, "timeout": 5}
    assert seen["protection"] == (True, ev)
    assert isinstance(seen["deadline"], float)
    # An older engine without those helpers: a plain call.
    del mod.aux_interrupt_protection, mod.aux_stream_deadline
    seen.clear()
    lb.EngineAux().complete(cancel=ev, messages=MSGS)
    assert seen["task"] == lb.TASK and "protection" not in seen
