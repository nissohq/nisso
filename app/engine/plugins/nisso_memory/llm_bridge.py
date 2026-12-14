"""The built-in Hindsight's LLM bridge: a small OpenAI-compatible server on 127.0.0.1 that answers
``POST /v1/chat/completions`` through the engine's auxiliary client (task ``nisso_hindsight``), so Hindsight's
retain, reflect and consolidation calls run on the user's own engine sign-in (an OAuth subscription or a key)
and no API key is ever handed to Hindsight.

    python -I <plugins>/nisso_memory/__main__.py bridge --port N [--token-file F]

The bearer token comes from a 0600 file or the ``NISSO_LLM_BRIDGE_TOKEN`` env var (removed from the
environment once read), never from argv. Every request needs ``Authorization: Bearer <token>``.

How each engine adapter gets the request (agent/auxiliary_client.py at v0.23.6). ``call_llm`` takes messages,
tools, temperature and max_tokens itself; ``response_format`` and ``tool_choice`` ride in ``extra_body``:
- ``openai`` (plain chat-completions clients): both are merged into the JSON body as sent.
- ``anthropic`` (_AnthropicCompletionsAdapter): the adapter translates ``extra_body.response_format`` into
  ``output_config.format``; any other extra_body key is passed through raw, so ``tool_choice`` goes in
  Anthropic's own shape (``{"type": "any"}``).
- ``prompt`` (Codex Responses, Bedrock Converse): the adapter drops both fields, so the schema and the
  must-call-a-tool rule go into the system message instead.
``tool_choice: none`` drops the tools; a named tool narrows the tools to it and becomes "required".
A provider that still rejects ``response_format`` (HTTP 400 naming it) gets one retry with the schema in the
system message. ``stream: true`` is refused (400): hindsight-api 0.9.1 never streams on its OpenAI provider.

Spend bounds. ``call_llm`` retries a transient failure and may walk a fallback ladder, each attempt with its own
timeout (CALL_TIMEOUT), so one request is also given a total deadline (TOTAL_DEADLINE): past it the bridge answers
504 and sets the request's cancel event (the engine's ``aux_interrupt_protection`` cancel source; the engine'
``aux_stream_deadline`` gets the same deadline). The app sets Hindsight's own timeout above it
(HINDSIGHT_API_LLM_TIMEOUT=150 in hindsight.env), so Hindsight never re-sends while the bridge still works on a
request. At most MAX_CONCURRENT upstream calls run at once, and a call the bridge stopped waiting for keeps its slot
until it really ends: a request that finds no slot within QUEUE_WAIT gets 429 with a short Retry-After.

Standalone: the engine is imported lazily (the engine's plugin loader also execs this file: no side effects at import).
Logs carry the method, path, status and timing only: never a header, the token or a prompt.
"""

from __future__ import annotations

import argparse
import copy
import hmac
import json
import logging
import os
import signal
import stat
import sys
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Protocol

TASK = "nisso_hindsight"
MODEL_ID = "nisso-aux"
HOST = "127.0.0.1"
TOKEN_ENV = "NISSO_LLM_BRIDGE_TOKEN"
MIN_TOKEN_LEN = 32
MAX_BODY = 32 * 1024 * 1024
# Per provider attempt (call_llm's ``timeout``) and for the whole request (retries and fallbacks included). Both
# stay below hindsight-api's default LLM timeout (120 s, config.py DEFAULT_LLM_TIMEOUT); the app raises that to 150 s.
CALL_TIMEOUT = 45.0
TOTAL_DEADLINE = 100.0
# Upstream calls at once (= HINDSIGHT_API_LLM_MAX_CONCURRENT in hindsight.env), and how long a request waits for a slot.
MAX_CONCURRENT = 4
QUEUE_WAIT = 10.0
BUSY_RETRY_AFTER = "5"
KIND_TTL = 60.0

logger = logging.getLogger("nisso_memory.llm_bridge")

JSON_OBJECT_NOTE = "Respond with only a single valid JSON object: no prose before or after it, no code fences."
TOOL_REQUIRED_NOTE = "You must answer by calling one of the provided tools, not with plain text."


class Backend(Protocol):
    def kind(self) -> str:
        """'openai', 'anthropic', 'prompt', or 'none' (no auxiliary provider)."""

    def complete(self, cancel: threading.Event | None = None, **kw: Any) -> Any:
        """One ``call_llm``-shaped request; returns a chat-completion-shaped response. ``cancel`` is set when the
        bridge has stopped waiting for it."""


def adapter_kind(client: Any) -> str:
    """How an engine auxiliary client carries ``response_format`` and ``tool_choice`` (see the module doc)."""
    if client is None:
        return "none"
    name = type(client).__name__
    if "Anthropic" in name:
        return "anthropic"
    if "Codex" in name or "Bedrock" in name:
        return "prompt"
    return "openai"


class EngineAux:
    """The real backend: the engine's auxiliary client for ``task`` (lazy imports; HERMES_HOME = the engine home)."""

    def __init__(self, task: str = TASK, clock=time.monotonic):
        self.task = task
        self._clock = clock
        self._kind: str | None = None
        self._at = 0.0
        self._lock = threading.Lock()

    def kind(self) -> str:
        with self._lock:
            if self._kind is not None and self._clock() - self._at < KIND_TTL:
                return self._kind
        from agent.auxiliary_client import get_text_auxiliary_client  # noqa: PLC0415

        try:
            client, _model = get_text_auxiliary_client(self.task)
        except Exception as e:  # noqa: BLE001 - unresolvable route: reported as no provider
            logger.warning("llm bridge: auxiliary client unavailable (%s)", type(e).__name__)
            return "none"
        kind = adapter_kind(client)
        if kind != "none":
            with self._lock:
                self._kind, self._at = kind, self._clock()
        return kind

    def complete(self, cancel: threading.Event | None = None, **kw: Any) -> Any:
        """``call_llm`` under the bridge's cancel event and total deadline, where this engine has the hooks
        (``aux_interrupt_protection``, ``aux_stream_deadline`` at v0.23.6); a plain call otherwise."""
        import contextlib  # noqa: PLC0415

        from agent import auxiliary_client as aux  # noqa: PLC0415

        with contextlib.ExitStack() as stack:
            protect = getattr(aux, "aux_interrupt_protection", None)
            if cancel is not None and callable(protect):
                stack.enter_context(protect(True, cancel_event=cancel))
            deadline = getattr(aux, "aux_stream_deadline", None)
            if callable(deadline):
                stack.enter_context(deadline(time.monotonic() + TOTAL_DEADLINE))
            return aux.call_llm(task=self.task, **kw)


# -- request shaping ---------------------------------------------------------------------------------------


class BadRequest(Exception):
    def __init__(self, message: str, param: str | None = None, status: int = 400):
        super().__init__(message)
        self.param = param
        self.status = status


def schema_note(rf: dict) -> str | None:
    """The prompt form of a ``response_format``; None for ``text`` or an unknown type."""
    t = rf.get("type")
    if t == "json_object":
        return JSON_OBJECT_NOTE
    if t == "json_schema":
        js = rf.get("json_schema")
        schema = js.get("schema") if isinstance(js, dict) else None
        if schema is None:
            return JSON_OBJECT_NOTE
        return ("Respond with only a JSON value that matches this JSON schema: no prose before or after it, no code "
                "fences.\n" + json.dumps(schema, ensure_ascii=False))
    return None


def with_system_note(messages: list[dict], note: str) -> list[dict]:
    """``messages`` with ``note`` appended to the first system message (or a new one in front). Copies."""
    out = [dict(m) for m in messages]
    if out and out[0].get("role") == "system":
        c = out[0].get("content")
        if isinstance(c, str):
            out[0]["content"] = f"{c}\n\n{note}" if c else note
            return out
        if isinstance(c, list):
            out[0]["content"] = [*c, {"type": "text", "text": note}]
            return out
    return [{"role": "system", "content": note}, *out]


def _tool_name(t: Any) -> str | None:
    fn = t.get("function") if isinstance(t, dict) else None
    return fn.get("name") if isinstance(fn, dict) else None


def plan(body: dict, kind: str, *, prompt_format: bool = False) -> dict:
    """The ``call_llm`` kwargs for an OpenAI chat-completions request body. The body's ``model`` is ignored."""
    messages = body.get("messages")
    if not isinstance(messages, list) or not messages or not all(isinstance(m, dict) for m in messages):
        raise BadRequest("messages must be a non-empty list of objects", "messages")
    messages = copy.deepcopy(messages)
    kw: dict[str, Any] = {"timeout": CALL_TIMEOUT}
    temperature = body.get("temperature")
    if isinstance(temperature, (int, float)) and not isinstance(temperature, bool):
        kw["temperature"] = temperature
    max_tokens = body.get("max_completion_tokens") or body.get("max_tokens")
    if isinstance(max_tokens, int) and not isinstance(max_tokens, bool) and max_tokens > 0:
        kw["max_tokens"] = max_tokens
    extra: dict[str, Any] = {}

    tools = body.get("tools") or None
    if tools is not None and not isinstance(tools, list):
        raise BadRequest("tools must be a list", "tools")
    tool_choice = body.get("tool_choice")
    if tools:
        required = False
        if tool_choice == "none":
            tools = None
        elif tool_choice == "required":
            required = True
        elif isinstance(tool_choice, dict) and tool_choice.get("type") == "function":
            name = _tool_name(tool_choice)
            narrowed = [t for t in tools if _tool_name(t) == name]
            if not narrowed:
                raise BadRequest("tool_choice names a tool that is not in tools", "tool_choice")
            tools, required = narrowed, True
        if required:
            if kind == "openai":
                extra["tool_choice"] = tool_choice
            elif kind == "anthropic":
                extra["tool_choice"] = {"type": "any"}
            else:
                messages = with_system_note(messages, TOOL_REQUIRED_NOTE)
    kw["tools"] = tools

    rf = body.get("response_format")
    if isinstance(rf, dict):
        note = schema_note(rf)
        if note is not None:
            if kind == "prompt" or prompt_format:
                messages = with_system_note(messages, note)
            else:
                extra["response_format"] = rf
    kw["messages"] = messages
    if extra:
        kw["extra_body"] = extra
    return kw


# -- response shaping --------------------------------------------------------------------------------------


def _f(obj: Any, name: str, default: Any = None) -> Any:
    if isinstance(obj, dict):
        return obj.get(name, default)
    return getattr(obj, name, default)


_FINISH = {"end_turn": "stop", "stop_sequence": "stop", "tool_use": "tool_calls", "max_tokens": "length",
           "completed": "stop", "incomplete": "length"}


def to_openai(resp: Any) -> dict:
    """An OpenAI ``chat.completion`` object from an engine adapter result (SDK object, namespace or dict)."""
    choices = _f(resp, "choices") or []
    if not choices:
        raise RuntimeError("the auxiliary client returned no choices")
    choice = choices[0]
    msg = _f(choice, "message") or {}
    content = _f(msg, "content")
    if isinstance(content, list):
        content = "".join(str(_f(p, "text") or "") for p in content) or None
    elif content is not None and not isinstance(content, str):
        content = str(content)
    calls = []
    for i, tc in enumerate(_f(msg, "tool_calls") or []):
        fn = _f(tc, "function") or {}
        args = _f(fn, "arguments")
        if not isinstance(args, str):
            args = json.dumps(args if args is not None else {}, ensure_ascii=False)
        calls.append({"id": _f(tc, "id") or f"call_{i}", "type": "function",
                      "function": {"name": _f(fn, "name") or "", "arguments": args}})
    finish = _f(choice, "finish_reason")
    finish = _FINISH.get(finish, finish) if isinstance(finish, str) else None
    if calls and finish in (None, "stop"):
        finish = "tool_calls"
    message: dict[str, Any] = {"role": "assistant", "content": content}
    if calls:
        message["tool_calls"] = calls
    out = {"id": f"chatcmpl-{uuid.uuid4().hex}", "object": "chat.completion", "created": int(time.time()),
           "model": MODEL_ID, "choices": [{"index": 0, "message": message, "finish_reason": finish or "stop"}]}
    usage = _f(resp, "usage")
    if usage is not None:
        p = int(_f(usage, "prompt_tokens", 0) or 0)
        c = int(_f(usage, "completion_tokens", 0) or 0)
        out["usage"] = {"prompt_tokens": p, "completion_tokens": c, "total_tokens": int(_f(usage, "total_tokens", 0) or p + c)}
    return out


# -- errors ------------------------------------------------------------------------------------------------


def _chain(exc: BaseException):
    seen = set()
    e: BaseException | None = exc
    while e is not None and id(e) not in seen:
        seen.add(id(e))
        yield e
        e = e.__cause__ or e.__context__


def upstream_status(exc: BaseException) -> int | None:
    for e in _chain(exc):
        s = getattr(e, "status_code", None)
        if not isinstance(s, int):
            s = getattr(getattr(e, "response", None), "status_code", None)
        if isinstance(s, int):
            return s
    return None


def _retry_after(exc: BaseException) -> str | None:
    """The upstream Retry-After, as delta-seconds or an HTTP-date (Hindsight parses both); None when absent or
    malformed."""
    from email.utils import parsedate_to_datetime  # noqa: PLC0415

    for e in _chain(exc):
        headers = getattr(getattr(e, "response", None), "headers", None)
        if headers is None:
            continue
        try:
            v = headers.get("retry-after") or headers.get("Retry-After")
        except Exception:  # noqa: BLE001 - an odd headers object
            v = None
        if not v:
            continue
        v = str(v).strip()
        if v.replace(".", "", 1).isdigit():
            return v
        if all(32 <= ord(ch) < 127 for ch in v):
            try:
                parsedate_to_datetime(v)
            except (TypeError, ValueError, IndexError, OverflowError):
                continue
            return v
    return None


def map_error(exc: BaseException) -> tuple[int, str, str, dict[str, str]]:
    """(status, type, code, headers) for an upstream failure. Upstream 401/403 become 502: Hindsight stops
    retrying on a 401 and would blame its own key (the bridge token). The upstream text is never echoed."""
    if any(isinstance(e, TimeoutError) or "Timeout" in type(e).__name__ for e in _chain(exc)):
        return 504, "timeout_error", "upstream_timeout", {}
    if any(type(e).__name__ == "AuxiliaryClientUnavailable" for e in _chain(exc)):
        return 503, "service_unavailable", "no_auxiliary_provider", {}
    s = upstream_status(exc)
    if s == 429:
        ra = _retry_after(exc)
        return 429, "rate_limit_error", "upstream_rate_limited", ({"Retry-After": ra} if ra else {})
    if s in (401, 403):
        return 502, "upstream_error", "upstream_auth_failed", {}
    if s in (400, 413, 422):
        return 400, "invalid_request_error", "upstream_rejected", {}
    if s in (503, 529):
        return 503, "service_unavailable", "upstream_overloaded", {}
    return 502, "upstream_error", "upstream_failed", {}


_RF_MARKERS = ("response_format", "json_schema", "output_config", "output_format", "structured output")


def rejects_response_format(exc: BaseException) -> bool:
    if upstream_status(exc) not in (400, 422):
        return False
    text = " ".join(str(e) for e in _chain(exc)).lower()
    return any(m in text for m in _RF_MARKERS)


# -- HTTP --------------------------------------------------------------------------------------------------


class BridgeServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, port: int, token: str, backend: Backend, *, max_concurrent: int, deadline: float,
                 queue_wait: float):
        self.token = token.encode()
        self.backend = backend
        self.slots = threading.BoundedSemaphore(max_concurrent)
        self.deadline = deadline
        self.queue_wait = queue_wait
        super().__init__((HOST, port), Handler)


def make_server(port: int, token: str, backend: Backend, *, max_concurrent: int = MAX_CONCURRENT,
                deadline: float = TOTAL_DEADLINE, queue_wait: float = QUEUE_WAIT) -> BridgeServer:
    """A bridge bound to 127.0.0.1:``port`` (0 = any free port); not yet serving."""
    if not isinstance(token, str) or len(token) < MIN_TOKEN_LEN:
        raise ValueError("token too short")
    if max_concurrent < 1:
        raise ValueError("max_concurrent must be at least 1")
    return BridgeServer(port, token, backend, max_concurrent=max_concurrent, deadline=deadline, queue_wait=queue_wait)


class Handler(BaseHTTPRequestHandler):
    server: BridgeServer
    protocol_version = "HTTP/1.1"
    server_version = "nisso-llm-bridge"
    sys_version = ""

    def log_message(self, format: str, *args: Any) -> None:  # noqa: A002 - http.server's signature
        """http.server's own access log is off: requests are logged by ``_send`` without headers."""

    # -- plumbing

    def _path(self) -> str:
        return self.path.split("?", 1)[0]

    def _send(self, status: int, obj: dict, headers: dict[str, str] | None = None, *, note: str = "") -> None:
        data = json.dumps(obj, ensure_ascii=False).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        for k, v in (headers or {}).items():
            self.send_header(k, v)
        if self.close_connection:
            self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.write(data)
        ms = (time.monotonic() - getattr(self, "_t0", time.monotonic())) * 1000
        logger.info("%s %s -> %d (%.0f ms%s)", self.command, self._path(), status, ms, f", {note}" if note else "")

    def _error(self, status: int, message: str, typ: str, code: str, param: str | None = None,
               headers: dict[str, str] | None = None, note: str = "") -> None:
        self._send(status, {"error": {"message": message, "type": typ, "code": code, "param": param}}, headers,
                   note=note)

    def _authorized(self) -> bool:
        h = self.headers.get("Authorization") or ""
        given = h[len("Bearer "):].strip().encode() if h.startswith("Bearer ") else b""
        return hmac.compare_digest(given, self.server.token)

    def _guard(self) -> bool:
        self._t0 = time.monotonic()
        if self._authorized():
            return True
        self.close_connection = True  # the body (if any) is not read
        self._error(401, "invalid or missing bearer token", "authentication_error", "invalid_api_key")
        return False

    def _body(self) -> dict | None:
        length = self.headers.get("Content-Length")
        if length is None or not length.isdigit():
            self.close_connection = True
            self._error(411, "Content-Length required", "invalid_request_error", "length_required")
            return None
        n = int(length)
        if n > MAX_BODY:
            self.close_connection = True
            self._error(413, "request body too large", "invalid_request_error", "body_too_large")
            return None
        try:
            body = json.loads(self.rfile.read(n) or b"null")
        except ValueError:
            body = None
        if not isinstance(body, dict):
            self._error(400, "the body must be a JSON object", "invalid_request_error", "invalid_json")
            return None
        return body

    # -- routes

    def do_GET(self) -> None:  # noqa: N802 - http.server's naming
        if not self._guard():
            return
        if self._path() == "/v1/models":
            self._send(200, {"object": "list", "data": [{"id": MODEL_ID, "object": "model", "created": 0,
                                                         "owned_by": "nisso"}]})
            return
        self._error(404, "not found", "invalid_request_error", "not_found")

    def do_POST(self) -> None:  # noqa: N802 - http.server's naming
        if not self._guard():
            return
        if self._path() != "/v1/chat/completions":
            self.close_connection = True
            self._error(404, "not found", "invalid_request_error", "not_found")
            return
        body = self._body()
        if body is None:
            return
        if body.get("stream") is True:
            self._error(400, "streaming is not supported by this endpoint", "invalid_request_error",
                        "stream_unsupported", "stream")
            return
        backend = self.server.backend
        try:
            kind = backend.kind()
        except Exception as e:  # noqa: BLE001
            logger.warning("llm bridge: provider lookup failed (%s)", type(e).__name__)
            kind = "none"
        if kind == "none":
            self._error(503, "no auxiliary LLM provider is configured in the engine", "service_unavailable",
                        "no_auxiliary_provider", note="no provider")
            return
        try:
            kw = plan(body, kind)
        except BadRequest as e:
            self._error(e.status, str(e), "invalid_request_error", "invalid_request", e.param)
            return
        srv = self.server
        if not srv.slots.acquire(timeout=srv.queue_wait):
            self._error(429, "the bridge is busy; retry shortly", "rate_limit_error", "bridge_busy",
                        headers={"Retry-After": BUSY_RETRY_AFTER}, note="busy")
            return
        cancel = threading.Event()
        done = threading.Event()
        result: dict[str, Any] = {"note": kind}

        def work() -> None:
            try:
                try:
                    resp = backend.complete(cancel=cancel, **kw)
                except Exception as e:
                    if ("response_format" not in (kw.get("extra_body") or {}) or not rejects_response_format(e)
                            or cancel.is_set()):
                        raise
                    logger.info("llm bridge: response_format rejected upstream; retrying with the schema in the prompt")
                    result["note"] = f"{kind}, response_format in prompt"
                    resp = backend.complete(cancel=cancel, **plan(body, kind, prompt_format=True))
                result["out"] = to_openai(resp)
            except BaseException as e:  # noqa: BLE001 - handed to the request thread
                result["error"] = e
            finally:
                # The slot is freed only when the upstream call has really ended, also after a 504.
                srv.slots.release()
                done.set()

        threading.Thread(target=work, name="llm-bridge-call", daemon=True).start()
        if not done.wait(srv.deadline):
            cancel.set()
            self._error(504, "the auxiliary LLM call did not finish in time", "timeout_error", "bridge_deadline",
                        note=f"{kind}, deadline")
            return
        note = result["note"]
        try:
            if "error" in result:
                raise result["error"]
            out = result["out"]
        except Exception as e:  # noqa: BLE001 - every upstream failure becomes an OpenAI-style error
            status, typ, code, headers = map_error(e)
            upstream = upstream_status(e)
            self._error(status, f"auxiliary LLM call failed ({type(e).__name__}"
                                f"{f', upstream HTTP {upstream}' if upstream else ''})",
                        typ, code, headers=headers, note=f"{note}, {type(e).__name__}")
            return
        self._send(200, out, note=note)


# -- CLI ---------------------------------------------------------------------------------------------------


def read_token(token_file: str | None) -> str:
    """The token from ``token_file`` (must not be readable by group or others) or the env var (then removed)."""
    if token_file:
        st = os.stat(token_file)
        if stat.S_IMODE(st.st_mode) & 0o077:
            raise ValueError("token file must be private (0600)")
        with open(token_file, encoding="utf-8") as f:
            token = f.read().strip()
    else:
        token = os.environ.pop(TOKEN_ENV, "").strip()
    if len(token) < MIN_TOKEN_LEN:
        raise ValueError("token missing or too short")
    return token


def parser() -> argparse.ArgumentParser:
    ap = argparse.ArgumentParser(prog="nisso_memory bridge", description="OpenAI-compatible bridge to the engine's "
                                 "auxiliary client, on 127.0.0.1 only.")
    ap.add_argument("--port", type=int, required=True, help="loopback port (0: any free port)")
    ap.add_argument("--token-file", help=f"0600 file holding the bearer token (default: ${TOKEN_ENV})")
    ap.add_argument("--max-concurrent", type=int, default=MAX_CONCURRENT, help="upstream calls at once")
    return ap


def main(argv: list[str] | None = None) -> int:
    try:
        a = parser().parse_args(argv)
    except SystemExit as e:
        return int(e.code or 0)
    if not 0 <= a.port <= 65535 or not 1 <= a.max_concurrent <= 64:
        print("bridge: invalid port or --max-concurrent", file=sys.stderr)
        return 2
    try:
        token = read_token(a.token_file)
    except (OSError, ValueError) as e:
        print(f"bridge: no usable token ({type(e).__name__}: {e})", file=sys.stderr)
        return 2
    logging.basicConfig(level=logging.INFO, stream=sys.stderr, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    try:
        srv = make_server(a.port, token, EngineAux(), max_concurrent=a.max_concurrent)
    except OSError as e:
        print(f"bridge: cannot listen on {HOST}:{a.port} ({type(e).__name__})", file=sys.stderr)
        return 1

    def _term(_sig: int, _frame: Any) -> None:
        raise SystemExit(0)

    signal.signal(signal.SIGTERM, _term)
    print(json.dumps({"ok": True, "host": HOST, "port": srv.server_address[1]}), flush=True)
    logger.info("llm bridge listening on %s:%d (task %s)", HOST, srv.server_address[1], TASK)
    try:
        srv.serve_forever(poll_interval=0.5)
    except KeyboardInterrupt:
        pass
    finally:
        srv.server_close()
    return 0
