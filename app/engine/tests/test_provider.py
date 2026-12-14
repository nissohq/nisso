"""Task 10: the provider class against the v0.23.6 MemoryProvider ABC stub."""

from __future__ import annotations

import inspect
import json

import pytest

import nisso_memory
from nisso_memory import config as cfgmod
from nisso_memory import provider as prov
from nisso_memory.provider import NissoMemoryProvider, agent_id_for
from nisso_memory.tools import TOOL_SCHEMAS

# hermes-agent v0.23.6 tools/toolsets.py _HERMES_CORE_TOOLS: a provider tool with one of these
# names is dropped by MemoryManager.add_provider (spec R8).
ENGINE_CORE_TOOLS_V0236 = frozenset({
    "web_search", "web_extract", "terminal", "process_manage", "read_file", "write_file", "patch", "search_files",
    "vision_analyze", "image_generate", "skills_list", "skill_view", "skill_manage", "browser_exec", "browser_cdp",
    "browser_dialog", "browser_vault", "text_to_speech", "todo_list", "memory", "session_search", "clarify",
    "execute_code", "delegate_task", "cronjob_manage", "kanban_show", "kanban_list", "kanban_complete",
    "kanban_block", "kanban_request_review", "kanban_request_changes", "kanban_heartbeat", "kanban_comment",
    "kanban_create", "kanban_link", "kanban_unblock", "kanban_attach", "kanban_attach_url", "kanban_attachments",
    "computer_use", "manage_connections",
})


class Collector:
    def __init__(self):
        self.providers = []

    def register_memory_provider(self, p):
        self.providers.append(p)


@pytest.fixture
def p(hermes_home, clock):
    p = NissoMemoryProvider(now=clock)
    p.initialize("s1", hermes_home=str(hermes_home), platform="cli", agent_context="primary")
    yield p
    p.shutdown()


def test_register_collects_one_provider():
    c = Collector()
    nisso_memory.register(c)
    assert len(c.providers) == 1 and c.providers[0].name == "nisso_memory"
    c2 = Collector()
    nisso_memory.register(c2)
    assert c2.providers[0] is not c.providers[0]  # a NEW instance per load


def test_tool_names_do_not_clash_with_core():
    assert not {t["name"] for t in TOOL_SCHEMAS} & ENGINE_CORE_TOOLS_V0236


def test_two_instances_two_homes_isolated(tmp_path, clock):
    h1, h2 = tmp_path / "h1", tmp_path / "profiles" / "work"
    a, b = NissoMemoryProvider(now=clock), NissoMemoryProvider(now=clock)
    a.initialize("s", hermes_home=str(h1))
    b.initialize("s", hermes_home=str(h2))
    try:
        r = json.loads(a.handle_tool_call("memory_save", {"content": "A pékség hétfőn zárva tart."}))
        assert r["ok"]
        assert json.loads(b.handle_tool_call("memory_search", {"query": "pékség"}))["results"] == []
        assert json.loads(a.handle_tool_call("memory_search", {"query": "pékség"}))["results"]
        assert (h1 / "nisso_memory" / "memory.db").exists() and (h2 / "nisso_memory" / "memory.db").exists()
        assert (a.agent_id, b.agent_id) == ("default", "work")
    finally:
        a.shutdown()
        b.shutdown()


def test_initialize_requires_engine_home(clock):
    with pytest.raises(ValueError):
        NissoMemoryProvider(now=clock).initialize("s")
    with pytest.raises(ValueError):
        NissoMemoryProvider(now=clock).initialize("s", hermes_home="relative/home")


def test_agent_id_rules(tmp_path):
    assert agent_id_for(tmp_path / "profiles" / "x", "ident") == "ident"
    assert agent_id_for(tmp_path / "profiles" / "x") == "x"
    assert agent_id_for(tmp_path / "home") == "default"


@pytest.mark.parametrize("context", ["subagent", "cron", "flush"])
def test_subagent_context_read_only(hermes_home, clock, context):
    p = NissoMemoryProvider(now=clock)
    p.initialize("s", hermes_home=str(hermes_home), agent_context=context)
    try:
        assert p.read_only
        r = json.loads(p.handle_tool_call("memory_save", {"content": "Nem szabad elmenteni ezt a tényt."}))
        assert r == {"ok": False, "error": "read_only_context"}
        assert json.loads(p.handle_tool_call("memory_search", {"query": "tény"}))["ok"]
        assert p.store.query("SELECT count(*) n FROM memories")[0]["n"] == 0
    finally:
        p.shutdown()


def test_tool_dispatch(p):
    assert [t["name"] for t in p.get_tool_schemas()] == [t["name"] for t in TOOL_SCHEMAS]
    saved = json.loads(p.handle_tool_call("memory_save", {"content": "Anna a pultos, keddenként dolgozik."},
                                          hermes_home="ignored", agent_identity="ignored"))
    assert saved["ok"]
    found = json.loads(p.handle_tool_call("memory_search", {"query": "Anna pultos"}))
    assert [r["id"] for r in found["results"]] == [saved["id"]]
    assert json.loads(p.handle_tool_call("nope", {}))["ok"] is False
    assert "memory_search" in p.system_prompt_block()


def test_store_uses_configured_tz(hermes_home, clock):
    cfgmod.save(hermes_home, {"tz": "America/New_York"})
    p = NissoMemoryProvider(now=clock)
    p.initialize("s", hermes_home=str(hermes_home))
    try:
        assert str(p.store.tz) == "America/New_York"
    finally:
        p.shutdown()


def test_config_roundtrip_and_bad_values(hermes_home):
    path = cfgmod.config_path(hermes_home)
    path.parent.mkdir(parents=True)
    path.write_text(json.dumps({"embedder": "weird", "digest_hour": 30, "extract_every_turns": 3,
                                "future_key": {"x": 1}, "tz": "Mars/Olympus"}))
    c = cfgmod.load(hermes_home)
    assert (c.embedder, c.digest_hour, c.extract_every_turns, c.tz) == ("auto", 23, 3, None)
    NissoMemoryProvider().save_config({"recall_mode": "nudge", "digest_hour": "21"}, str(hermes_home))
    raw = json.loads(path.read_text())
    assert raw["future_key"] == {"x": 1} and raw["recall_mode"] == "nudge" and raw["digest_hour"] == 21
    assert cfgmod.load(hermes_home).recall_mode == "nudge"
    with pytest.raises(ValueError):
        cfgmod.save(hermes_home, {"recall_mode": "loud"})
    path.write_text("{not json")
    assert cfgmod.load(hermes_home) == cfgmod.Config()
    keys = {f["key"] for f in NissoMemoryProvider().get_config_schema()}
    assert keys == {"embedder", "recall_mode", "extract_every_turns", "extract_idle_minutes", "digest_hour",
                    "strict_command_filter"}


def test_no_module_level_state():
    for mod in (prov, cfgmod):
        for k, v in vars(mod).items():
            if k.startswith("__") or inspect.ismodule(v) or inspect.isclass(v) or callable(v):
                continue
            assert not isinstance(v, (list, dict, set, bytearray)), f"{mod.__name__}.{k} is mutable"
    for k, v in vars(NissoMemoryProvider).items():
        if not k.startswith("__") and not callable(v) and not isinstance(v, (property, staticmethod, classmethod)):
            assert not isinstance(v, (list, dict, set)), k


def test_is_available_false_without_fts5(monkeypatch):
    p = NissoMemoryProvider()
    assert p.is_available()
    monkeypatch.setattr(prov, "fts5_available", lambda: False)
    assert not p.is_available() and "FTS5" in p.unavailable_reason()


def test_backup_paths_empty():
    assert NissoMemoryProvider().backup_paths() == []
