"""Real-engine smoke of the bundled nisso_memory provider (build-pack.sh core, after the payload is assembled).

Run with the pack's venv interpreter, PYTHONPATH=<pack>/hermes/hermes-agent, and a throwaway HERMES_HOME and HOME
under the build's work dir (env -i, dead proxy: nothing reaches the network or the builder's homes). It checks what
the AST selftest cannot: the engine's own discovery finds and loads the provider (bundled, not shadowed), every module of
the dir survives the engine's loader (it execs each top-level *.py), the profile name the engine hands over is the agent id
the app's CLI derives, a save and a gated recall work, and the recall text passes through the engine'
``build_memory_context_block`` as exactly one fence, without the "pre-wrapped" warning. Then the vendored Hindsight
provider: bundled, its client importable, available in local_external mode from $HERMES_HOME/hindsight/config.json
only (a ~/.hindsight/config.json is ignored: the vendored patch), and no backup path in the user's home. Last the LLM
bridge (pack.json plugins.llmBridge): it imports beside the engine's auxiliary client, binds 127.0.0.1 only, refuses a
missing token and answers one chat completion through a fake backend (no LLM call, no network beyond loopback).

    memory_plugin_smoke.py            (HERMES_HOME = the default profile's home)
"""

from __future__ import annotations

import json
import logging
import os
import sys


class _Capture(logging.Handler):
    def __init__(self) -> None:
        super().__init__(logging.WARNING)
        self.messages: list[str] = []

    def emit(self, record: logging.LogRecord) -> None:
        self.messages.append(record.getMessage())


def fail(msg: str) -> None:
    print(f"memory plugin smoke FAILED: {msg}", file=sys.stderr)
    sys.exit(1)


def main() -> None:
    cap = _Capture()
    logging.getLogger().addHandler(cap)
    from agent.memory_context import build_memory_context_block
    from hermes_cli.profiles import get_active_profile_name
    from plugins.memory import _is_bundled, discover_memory_providers, find_provider_dir, load_memory_provider

    home = os.environ["HERMES_HOME"]
    found = {name: avail for name, _desc, avail in discover_memory_providers()}
    if not found.get("nisso_memory"):
        fail(f"nisso_memory not discovered as available: {found}")
    d = find_provider_dir("nisso_memory")
    if d is None or not _is_bundled(d):
        fail(f"nisso_memory is not the bundled copy: {d}")
    p = load_memory_provider("nisso_memory")
    if p is None or p.name != "nisso_memory":
        fail("load_memory_provider returned no nisso_memory provider")
    profile = get_active_profile_name()
    p.initialize("smoke", hermes_home=home, agent_context="primary", agent_identity=profile, platform="cli")
    from plugins.memory.nisso_memory.config import agent_id_for

    if p._agent_id != agent_id_for(home) or p._agent_id != profile:
        fail(f"agent id {p._agent_id!r} vs CLI {agent_id_for(home)!r} vs engine profile {profile!r}")
    names = sorted(t["name"] for t in p.get_tool_schemas())
    if names != ["daily_log", "memory_retract", "memory_save", "memory_search", "recall"]:
        fail(f"tools: {names}")
    r = json.loads(p.handle_tool_call("memory_save", {
        "content": "Smoke note: the flour supplier is the Baker mill in Rivertown.", "keywords": "flour, baker mill"}))
    if not r.get("ok"):
        fail(f"memory_save: {r}")
    for k in range(12):  # bm25 needs a corpus before a strict hit clears the lexical floor
        p.handle_tool_call("memory_save", {"content": f"Filler note {k}: recipe {k} bakes for {k * 5 + 20} minutes.",
                                           "allow_duplicate": True})
    raw = p.prefetch("Baker mill flour supplier", session_id="smoke")
    if f"[#{r['id']} " not in raw:
        fail(f"prefetch did not recall the note: {raw!r}")
    block = build_memory_context_block(raw)
    if block.count("<memory-context>") != 1 or block.count("</memory-context>") != 1 or "<memory-context " in block:
        fail(f"fence: {block!r}")
    if any("pre-wrapped" in m for m in cap.messages):
        fail("the engine stripped a pre-wrapped context")
    p.shutdown()
    hindsight_smoke(home, found)
    bridge_smoke()
    print(f"memory plugin smoke ok: discovered, loaded, agent {profile}, recall fenced once; hindsight plugin ok; "
          "llm bridge ok")


def hindsight_smoke(home: str, found: dict) -> None:
    from pathlib import Path

    from plugins.memory import _is_bundled, find_provider_dir, load_memory_provider

    if "hindsight" not in found:
        fail(f"hindsight not discovered: {found}")
    d = find_provider_dir("hindsight")
    if d is None or not _is_bundled(d):
        fail(f"hindsight is not the bundled copy: {d}")
    import hindsight_client  # noqa: F401 - the client the local_external mode needs

    user = Path(os.environ["HOME"]) / ".hindsight"
    user.mkdir(parents=True, exist_ok=True)
    (user / "config.json").write_text(json.dumps({"mode": "local_external", "api_url": "http://127.0.0.1:9"}))
    p = load_memory_provider("hindsight")
    if p is None:
        fail("load_memory_provider returned no hindsight provider")
    if p.is_available():
        fail("hindsight read the user's ~/.hindsight/config.json")
    if p.backup_paths():
        fail(f"hindsight backup paths: {p.backup_paths()}")
    cfg = Path(home) / "hindsight" / "config.json"
    cfg.parent.mkdir(parents=True, exist_ok=True)
    cfg.write_text(json.dumps({"mode": "local_external", "api_url": "http://127.0.0.1:9", "bank_id": "default-default"}))
    if not p.is_available():
        fail("hindsight not available in local_external mode with the engine's config")


def bridge_smoke() -> None:
    import http.client
    import secrets
    import threading
    from types import SimpleNamespace

    from agent.auxiliary_client import call_llm, get_text_auxiliary_client  # noqa: F401 - what the bridge calls
    from plugins.memory.nisso_memory import llm_bridge

    class Fake:
        def __init__(self) -> None:
            self.calls: list[dict] = []

        def kind(self) -> str:
            return "anthropic"

        def complete(self, cancel=None, **kw):
            self.calls.append(kw)
            msg = SimpleNamespace(content='{"ok": true}', tool_calls=None)
            return SimpleNamespace(choices=[SimpleNamespace(message=msg, finish_reason="stop")], usage=None)

    token = secrets.token_hex(32)
    fake = Fake()
    srv = llm_bridge.make_server(0, token, fake)
    if srv.server_address[0] != "127.0.0.1":
        fail(f"llm bridge bound {srv.server_address[0]}")
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    try:
        def post(tok: str) -> tuple[int, dict]:
            c = http.client.HTTPConnection("127.0.0.1", srv.server_address[1], timeout=10)
            body = {"model": "nisso-aux", "messages": [{"role": "user", "content": "hi"}],
                    "response_format": {"type": "json_object"}}
            c.request("POST", "/v1/chat/completions", body=json.dumps(body),
                      headers={"Authorization": f"Bearer {tok}", "Content-Type": "application/json"})
            r = c.getresponse()
            out = json.loads(r.read() or b"{}")
            c.close()
            return r.status, out

        if post("wrong")[0] != 401:
            fail("llm bridge accepted a wrong token")
        status, out = post(token)
        if status != 200 or out["choices"][0]["message"]["content"] != '{"ok": true}':
            fail(f"llm bridge: {status} {out}")
        if fake.calls[0].get("extra_body") != {"response_format": {"type": "json_object"}}:
            fail(f"llm bridge did not pass response_format on: {fake.calls[0]}")
    finally:
        srv.shutdown()
        srv.server_close()


if __name__ == "__main__":
    main()
