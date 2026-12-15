"""A share's bot with Hindsight memory: bound to the source bot's bank by the share's rules, and to nothing else."""

from __future__ import annotations

import json
from pathlib import Path
from types import SimpleNamespace

import pytest

from nisso_memory import hindsight_share as hs
from nisso_memory import share

SHARE = "share-0123456789abcdef"
URL = "http://127.0.0.1:52100"


@pytest.fixture
def engine(tmp_path):
    root = tmp_path / "home"
    for name in ("kira", "mira", SHARE):
        (root / "profiles" / name).mkdir(parents=True)
    for name in ("kira", "mira"):
        hindsight(root / "profiles" / name, f"{name}-default")
    hindsight(root / "profiles" / SHARE, f"{SHARE}-default")
    return root


def hindsight(home: Path, bank: str, **changes) -> None:
    (home / "hindsight").mkdir(exist_ok=True)
    data = {"mode": "local_external", "api_url": URL, "bank_id": bank} | changes
    (home / "hindsight" / "config.json").write_text(json.dumps(data))


def home(engine):
    return engine / "profiles" / SHARE


def rules(engine, mode="shared", guestServer=None, **memory):
    own = mode == "own"
    m = {"mode": mode, "backend": "hindsight", "home": None if own else str(engine / "profiles" / "kira"),
         "agentId": None if own else "kira", "dbId": None, "bank": None if own else "kira-default"} | memory
    data = {"version": 1, "shareId": SHARE[6:], "guestName": "Anna", "tools": [], "mcpServers": [], "memory": m}
    if guestServer:
        data["guestServer"] = guestServer
    (home(engine) / "nisso-share.json").write_text(json.dumps(data))


def provider(**over):
    """The plugin's provider after it read its settings: some of them name other banks, as a chats entry, a template, a
    repository's config or the environment could."""
    return SimpleNamespace(**({
        "_mode": "local_external", "_api_url": "http://127.0.0.1:9", "_bank_id": "elsewhere", "_static_bank_id": "env-bank",
        "_bank_source": "repository config", "_bank_id_template": "x-{user}", "_mirror_to_own_bank": True,
        "_additional_bank_ids": ["mira-default"], "_recall_additional_bank_ids": ["mira-default"],
        "_write_bank_ids": ["elsewhere", "mira-default"], "_retain_tags": ["t"], "_tags": ["t"], "_recall_tags": ["t"],
        "_recall_exclude_tags": ["x"], "_reflect_tags": ["t"], "_page_tools": True, "_page_create_tool": True,
        "_session_context_refs": ["model"], "_mirror_builtin_memory": True, "_retain_user_prefix": "User",
        "_retain_context": "conversation", "_writes_disabled": False, "_auto_retain": True, "_auto_recall": True,
        "_session_id": "s1",
    } | over))


def test_an_owners_bot_is_left_alone(engine):
    p = provider()
    assert hs.enforce(p, engine / "profiles" / "kira")
    assert (p._bank_id, p._additional_bank_ids, p._page_tools) == ("elsewhere", ["mira-default"], True)
    assert hs.may_read(p) and hs.may_write(p, ["anything"])
    assert hs.prompt(p, "block") == "block"


@pytest.mark.parametrize("mode", ["shared", "read"])
def test_the_source_bots_bank_and_no_other(engine, mode):
    rules(engine, mode)
    p = provider()
    assert hs.enforce(p, home(engine))
    assert (p._bank_id, p._static_bank_id, p._write_bank_ids, p._api_url) == ("kira-default", "kira-default", ["kira-default"], URL)
    assert (p._bank_id_template, p._mirror_to_own_bank, p._additional_bank_ids, p._recall_additional_bank_ids) == ("", False, [], [])
    assert (p._recall_tags, p._recall_exclude_tags, p._reflect_tags) == (None, None, None)
    assert (p._page_tools, p._page_create_tool, p._session_context_refs, p._mirror_builtin_memory) == (False, False, [], False)
    assert (p._retain_tags, p._tags, p._retain_user_prefix) == ([f"share-{SHARE[6:]}"], [f"share-{SHARE[6:]}"], "Anna")
    assert "Anna" in p._retain_context
    assert hs.may_read(p)
    assert not hs.may_write(p, ["mira-default"])
    assert hs.may_write(p, ["kira-default"]) == (mode == "shared")
    assert (p._writes_disabled, p._auto_retain) == ((True, False) if mode == "read" else (False, True))


def test_own_is_the_shares_own_bank(engine):
    rules(engine, "own")
    p = provider()
    assert hs.enforce(p, home(engine))
    assert (p._bank_id, p._write_bank_ids, p._api_url) == (f"{SHARE}-default", [f"{SHARE}-default"], "http://127.0.0.1:9")
    assert hs.may_write(p, [f"{SHARE}-default"]) and not hs.may_write(p, ["kira-default"])
    text = hs.prompt(p, "block")
    assert text.startswith(share.guest_prompt("Anna")) and text.endswith("block")


def no_memory(engine, p):
    assert not hs.enforce(p, home(engine))
    assert p._mode == "disabled" and p._writes_disabled and not p._auto_retain and not p._auto_recall
    assert not hs.may_read(p) and not hs.may_write(p, [p._bank_id]) and not hs.may_write(p, [])
    assert p._additional_bank_ids == [] and p._page_tools is False
    text = hs.prompt(p, "block")
    assert text.startswith("## Who you are talking to") and "block" not in text


def breakages(engine):
    kira = engine / "profiles" / "kira"
    yield "no rules", lambda: (home(engine) / "nisso-share.json").unlink()
    yield "broken rules", lambda: (home(engine) / "nisso-share.json").write_text("{")
    yield "another bank in the rules", lambda: rules(engine, bank="mira-default")
    yield "a bank with a dbId", lambda: rules(engine, dbId="0" * 32)
    yield "a bad bank name", lambda: rules(engine, bank="../x")
    yield "an unknown memory", lambda: rules(engine, backend="other")
    yield "own with a bank", lambda: rules(engine, "own", bank="kira-default")
    yield "Nisso's memory in the rules", lambda: rules(engine, backend="nisso", bank=None, dbId="0" * 32)
    yield "the source renamed", lambda: kira.rename(engine / "profiles" / "kira2")
    yield "the source deleted", lambda: __import__("shutil").rmtree(kira)
    yield "the source has another bank", lambda: hindsight(kira, "mira-default")
    yield "the source's settings are gone", lambda: (kira / "hindsight" / "config.json").unlink()
    yield "the source's Hindsight is not on this Mac", lambda: hindsight(kira, "kira-default", api_url="https://x.example")
    yield "the source's Hindsight is in the cloud", lambda: hindsight(kira, "kira-default", mode="cloud")
    yield "a link for the settings", lambda: ((kira / "hindsight" / "config.json").unlink(), (kira / "hindsight" / "config.json").symlink_to(engine / "profiles" / "mira" / "hindsight" / "config.json"))
    yield "another bot as the source", lambda: rules(engine, home=str(engine / "profiles" / "mira"), bank="mira-default")
    yield "a source outside the engine", lambda: rules(engine, home="/tmp", agentId="tmp")


def test_anything_doubtful_is_no_memory(engine):
    for what, breaks in breakages(engine):
        rules(engine)
        hindsight(engine / "profiles" / "kira", "kira-default")
        breaks()
        try:
            no_memory(engine, provider())
        except AssertionError as e:
            raise AssertionError(what) from e
        if not (engine / "profiles" / "kira").exists():
            for n in ("kira2",):
                if (engine / "profiles" / n).exists():
                    (engine / "profiles" / n).rename(engine / "profiles" / "kira")
            (engine / "profiles" / "kira").mkdir(exist_ok=True)


def test_a_cloud_setting_in_the_share_is_no_memory(engine):
    rules(engine)
    no_memory(engine, provider(_mode="cloud"))


@pytest.mark.parametrize("change", ["own", "read", "renamed", "another bank"])
def test_a_change_of_the_rules_ends_the_bound_memory(engine, change):
    rules(engine)
    p = provider()
    assert hs.enforce(p, home(engine))
    if change == "renamed":
        (engine / "profiles" / "kira").rename(engine / "profiles" / "kira2")
    elif change == "another bank":
        hindsight(engine / "profiles" / "kira", "kira-2")
    else:
        rules(engine, change)
    assert not hs.may_read(p) and not hs.may_write(p, ["kira-default"])
    assert hs.prompt(p, "block") == share.guest_prompt("Anna")


def test_a_conversation_with_the_guests_tools_writes_nothing_to_the_source(engine):
    rules(engine)
    p = provider(_session_id="s2")
    assert hs.enforce(p, home(engine))
    share.mark_guest_tools(home(engine), "s2")
    assert hs.may_read(p) and not hs.may_write(p, ["kira-default"])
    p._session_id = "s3"
    assert hs.may_write(p, ["kira-default"])
    rules(engine, "own")
    own = provider(_session_id="s2")
    assert hs.enforce(own, home(engine)) and hs.may_write(own, [f"{SHARE}-default"])


def test_the_prompt_names_the_guest_and_carries_what_the_source_knows(engine):
    (engine / "profiles" / "kira" / "memories").mkdir()
    (engine / "profiles" / "kira" / "memories" / "USER.md").write_text("Gergő a pékség tulajdonosa.")
    rules(engine)
    p = provider()
    hs.enforce(p, home(engine))
    text = hs.prompt(p, "block")
    assert text.index("Anna") < text.index("Gergő a pékség tulajdonosa.") < text.index("block")


def test_older_rules_name_no_backend_and_stay_nissos(engine):
    data = {"version": 1, "shareId": SHARE[6:], "guestName": "Anna", "tools": [], "mcpServers": [],
            "memory": {"mode": "shared", "home": str(engine / "profiles" / "kira"), "agentId": "kira", "dbId": "0" * 32}}
    (home(engine) / "nisso-share.json").write_text(json.dumps(data))
    s = share.load(home(engine))
    assert (s.backend, s.bank) == ("nisso", None)
    with pytest.raises(share.ShareMemoryError):
        share.source_bank(home(engine), s)
    no_memory(engine, provider())


def test_the_mark_of_the_guests_tools_goes_on_into_a_compression_or_a_branch(engine):
    rules(engine)
    p = provider(_session_id="s1")
    assert hs.enforce(p, home(engine))
    share.mark_guest_tools(home(engine), "s1")
    hs.session_switched(p, "s2", "s1", False)
    hs.session_switched(p, "s3", "s1", True)  # a new conversation
    p._session_id = "s2"
    assert not hs.may_write(p, ["kira-default"])
    p._session_id = "s3"
    assert hs.may_write(p, ["kira-default"])


def test_a_compression_with_the_guests_tools_on_offer_marks_the_conversation(engine, monkeypatch):
    rules(engine, guestServer="nisso_guest")
    p = provider(_session_id="s1")
    assert hs.enforce(p, home(engine))
    monkeypatch.setattr(hs, "_guest_tools_offered", lambda home: True)
    hs.before_compress(p)
    assert share.guest_tools_used(home(engine), "s1") and not hs.may_write(p, ["kira-default"])


def test_a_mark_that_cannot_be_written_holds_all_the_same(engine, monkeypatch):
    rules(engine)
    p = provider(_session_id="s1")
    assert hs.enforce(p, home(engine))
    monkeypatch.setattr(share, "mark_guest_tools", lambda *a: (_ for _ in ()).throw(share.ShareMemoryError("disk")))
    monkeypatch.setattr(share, "guest_tools_used", lambda home, s: s == "s1")
    hs.session_switched(p, "s2", "s1", False)
    p._session_id = "s2"
    assert not hs.may_write(p, ["kira-default"])


def test_no_page_tools_and_nothing_once_ended(engine):
    rules(engine)
    p = provider()
    assert hs.enforce(p, home(engine))
    assert hs.may_call(p, "hindsight_recall") and not hs.may_call(p, "hindsight_read_page")
    assert hs.tool_document(p).startswith("s1-tool-")
    rules(engine, "own")
    assert not hs.may_call(p, "hindsight_recall")
    owner = provider()
    hs.enforce(owner, engine / "profiles" / "kira")
    assert hs.may_call(owner, "hindsight_read_page") and hs.tool_document(owner) is None
