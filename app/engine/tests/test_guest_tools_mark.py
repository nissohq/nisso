"""A conversation that had the guest's own tools on offer is marked for good: nisso-guest-tools.json in the share's home.
Whatever cannot be marked does not go on."""

from __future__ import annotations

import json
import os
import stat
import threading

import pytest
from nisso_jail import guest_tools as gt

SHARE = "share-0123456789abcdef"
OTHER = "share-fedcba9876543210"
LOOK = "mcp__nisso_guest__look"
STAMP = {"session": "s1", "turn": "t1"}


@pytest.fixture
def home(tmp_path):
    h = tmp_path / "profiles" / SHARE
    h.mkdir(parents=True)
    return h


def sessions(home):
    return json.loads((home / gt.MARK_FILE).read_text(encoding="utf-8"))["sessions"]


def test_the_names():
    assert (gt.MARK_FILE, gt.GUEST_SERVER, gt.TURN_ARG) == ("nisso-guest-tools.json", "nisso_guest", "_nisso_turn")


def test_a_mark_is_kept(home):
    assert not gt.used(home, "s1")
    gt.mark(home, "s1")
    gt.mark(home, "s1")
    gt.mark(home, "s2")
    assert json.loads((home / gt.MARK_FILE).read_text()) == {"version": 1, "sessions": ["s1", "s2"]}
    assert stat.S_IMODE((home / gt.MARK_FILE).stat().st_mode) == 0o600
    assert gt.used(home, "s1") and gt.used(home, "s2") and not gt.used(home, "s3")


@pytest.mark.parametrize("session", ["", None, 1])
def test_a_mark_needs_a_session(home, session):
    with pytest.raises(Exception):
        gt.mark(home, session)
    assert not (home / gt.MARK_FILE).exists()


def test_two_threads_marking_at_once_keep_both(home):
    start = threading.Barrier(2)

    def marks(prefix):
        start.wait()
        for n in range(40):
            gt.mark(home, f"{prefix}{n}")

    threads = [threading.Thread(target=marks, args=(p,)) for p in "ab"]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert sorted(sessions(home)) == sorted(f"{p}{n}" for p in "ab" for n in range(40))


def bad_files(home, tmp_path):
    path = home / gt.MARK_FILE
    target = tmp_path / "target.json"
    target.write_text(json.dumps({"version": 1, "sessions": []}))
    yield "a link", lambda: path.symlink_to(target)
    for text in ("{", "", "[]", "null", '{"version": 2, "sessions": []}', '{"version": 1}', '{"version": 1, "sessions": [1]}',
                 '{"version": 1, "sessions": "s1"}', '{"version": true, "sessions": []}'):
        yield text, lambda text=text: path.write_text(text)
    yield "not utf-8", lambda: path.write_bytes(b"\xff")
    yield "a folder", lambda: path.mkdir()
    yield "a pipe", lambda: os.mkfifo(path)


def test_a_file_that_cannot_be_read_counts_as_used_and_takes_no_mark(home, tmp_path):
    for what, breaks in bad_files(home, tmp_path):
        breaks()
        assert gt.used(home, "s9"), what
        with pytest.raises(Exception):
            gt.mark(home, "s9")
            pytest.fail(what)
        assert json.loads((tmp_path / "target.json").read_text()) == {"version": 1, "sessions": []}, what
        path = home / gt.MARK_FILE
        path.rmdir() if path.is_dir() and not path.is_symlink() else path.unlink()


# --- before the model: mark_offered_turn


@pytest.fixture
def share(fake_engine, home):
    fake_engine.home = home
    return home


def test_a_turn_with_a_guest_tool_on_offer_is_marked(fake_engine, share):
    fake_engine.register(share, LOOK)
    assert gt.mark_offered_turn(session_id="s1", turn_id="t1", model="m") is None
    assert sessions(share) == ["s1"]


def test_a_turn_without_one_is_not(fake_engine, share):
    fake_engine.register(share, "mcp__notes__look")
    fake_engine.register(share, "read_file")
    assert gt.mark_offered_turn(session_id="s1", turn_id="t1") is None
    assert not (share / gt.MARK_FILE).exists()


def test_another_shares_guest_tool_marks_nothing_here(fake_engine, share):
    other = share.parent / OTHER
    other.mkdir()
    fake_engine.register(other, LOOK)
    assert gt.mark_offered_turn(session_id="s1", turn_id="t1") is None
    assert not (share / gt.MARK_FILE).exists() and not (other / gt.MARK_FILE).exists()


def test_the_owners_bot_is_never_marked(fake_engine, tmp_path):
    owner = tmp_path / "profiles" / "kira"
    owner.mkdir(parents=True)
    fake_engine.home = owner
    fake_engine.register(owner, LOOK)
    assert gt.mark_offered_turn(session_id="s1", turn_id="t1") is None
    assert gt.mark_guest_tool(tool_name=LOOK, args={}, task_id="x", session_id="s1", turn_id="t1") is None
    assert list(owner.iterdir()) == []


def test_without_a_profile_nothing_is_marked(fake_engine):
    assert gt.mark_offered_turn(session_id="s1", turn_id="t1") is None


def unwritable(share, how):
    if how == "no session":
        return {"session_id": ""}
    if how == "broken file":
        (share / gt.MARK_FILE).write_text("{")
    elif how == "read-only home":
        share.chmod(0o500)
    return {"session_id": "s1"}


@pytest.mark.parametrize("how", ["no session", "broken file", "read-only home", "broken registry"])
def test_a_turn_that_cannot_be_marked_does_not_go_on(fake_engine, share, how):
    fake_engine.register(share, LOOK)
    fake_engine.broken = how == "broken registry"
    try:
        answer = gt.mark_offered_turn(turn_id="t1", **unwritable(share, how))
    finally:
        share.chmod(0o700)
    assert answer["action"] == "block" and "guest" in answer["message"]


# --- the turn that runs: nisso-guest-turns.json, for the host (Ruling R9)


def turns(home):
    return json.loads((home / gt.TURNS_FILE).read_text(encoding="utf-8"))


def test_each_turn_of_a_share_with_the_guest_server_is_recorded_before_the_model(fake_engine, share):
    assert gt.recorded_turn(share, "s1") is None  # no file yet
    assert gt.mark_offered_turn(session_id="s1", turn_id="t1") is None  # nothing on offer: recorded all the same
    assert gt.mark_offered_turn(session_id="s2", turn_id="u1") is None
    assert gt.mark_offered_turn(session_id="s1", turn_id="t2") is None
    assert turns(share) == {"version": 1, "turns": {"s2": "u1", "s1": "t2"}}  # the latest last
    assert stat.S_IMODE((share / gt.TURNS_FILE).stat().st_mode) == 0o600
    assert [gt.recorded_turn(share, s) for s in ("s1", "s2", "s3")] == ["t2", "u1", None]
    assert not (share / gt.MARK_FILE).exists()


def test_a_share_without_the_guest_server_records_no_turn(fake_engine, share, monkeypatch):
    monkeypatch.setattr(gt, "_may_have_guest_server", lambda home: False)
    assert gt.mark_offered_turn(session_id="s1", turn_id="t1") is None
    assert not (share / gt.TURNS_FILE).exists()


def test_the_record_keeps_the_latest_conversations(home):
    for n in range(gt.MAX_TURNS + 5):
        gt.record_turn(home, f"s{n}", f"t{n}")
    kept = turns(home)["turns"]
    assert len(kept) == gt.MAX_TURNS and "s0" not in kept and kept[f"s{gt.MAX_TURNS + 4}"] == f"t{gt.MAX_TURNS + 4}"


@pytest.mark.parametrize("how", ["no session", "no turn", "broken file", "read-only home"])
def test_a_turn_that_cannot_be_recorded_does_not_go_on(fake_engine, share, how):
    kwargs = {"session_id": "" if how == "no session" else "s1", "turn_id": "" if how == "no turn" else "t1"}
    if how == "broken file":
        (share / gt.TURNS_FILE).write_text("{")
    elif how == "read-only home":
        share.chmod(0o500)
    try:
        answer = gt.mark_offered_turn(**kwargs)
    finally:
        share.chmod(0o700)
    assert answer["action"] == "block"
    if how == "broken file":
        assert (share / gt.TURNS_FILE).read_text() == "{"  # left as it is


def test_a_turn_that_ended_is_recorded_as_ended_until_the_next_begins(fake_engine, share):
    """on_session_end, at the end of each turn: the host relays no call stamped with a turn that ended."""
    gt.mark_offered_turn(session_id="s1", turn_id="t1")
    gt.mark_offered_turn(session_id="s2", turn_id="u1")
    assert gt.end_recorded_turn(session_id="s9", turn_id="t1") is None  # by the turn: the session may have a new id
    assert turns(share) == {"version": 1, "turns": {"s1": "t1", "s2": "u1"}, "ended": {"s1": "t1"}}
    assert gt.turn_ended(share, "s1") and not gt.turn_ended(share, "s2") and not gt.turn_ended(share, "s3")
    gt.end_recorded_turn(session_id="s1", turn_id="t0")  # one that is no longer the record: nothing changes
    gt.mark_offered_turn(session_id="s1", turn_id="t2")
    assert turns(share) == {"version": 1, "turns": {"s2": "u1", "s1": "t2"}}
    assert gt.recorded_turn(share, "s1") == "t2" and not gt.turn_ended(share, "s1")


def test_ending_a_turn_never_raises_and_leaves_a_broken_file_as_it_is(fake_engine, share):
    (share / gt.TURNS_FILE).write_text("{")
    assert gt.end_recorded_turn(session_id="s1", turn_id="t1") is None
    assert (share / gt.TURNS_FILE).read_text() == "{"


def test_a_share_without_the_guest_server_ends_no_turn(fake_engine, share, monkeypatch):
    monkeypatch.setattr(gt, "_may_have_guest_server", lambda home: False)
    assert gt.end_recorded_turn(session_id="s1", turn_id="t1") is None
    assert not (share / gt.TURNS_FILE).exists()


def test_a_turns_file_that_cannot_be_read_is_an_error(home, tmp_path):
    path = home / gt.TURNS_FILE
    target = tmp_path / "target.json"
    target.write_text(json.dumps({"version": 1, "turns": {}}))
    for breaks in (lambda: path.symlink_to(target), lambda: path.write_text("{"), lambda: path.write_text('{"version": 1, "turns": {"s1": 1}}'),
                   lambda: path.write_text('{"version": 2, "turns": {}}'), lambda: path.mkdir(),
                   lambda: path.write_text('{"version": 1, "turns": {}, "ended": {"s1": 1}}')):
        breaks()
        with pytest.raises(gt.MarkError):
            gt.recorded_turn(home, "s1")
        with pytest.raises(gt.MarkError):
            gt.record_turn(home, "s1", "t1")
        path.rmdir() if path.is_dir() and not path.is_symlink() else path.unlink()
    assert json.loads(target.read_text()) == {"version": 1, "turns": {}}


# --- before a call: mark_guest_tool


def test_a_guest_tool_call_is_marked_and_stamped(fake_engine, share):
    fake_engine.register(share, LOOK)
    answer = gt.mark_guest_tool(tool_name=LOOK, args={"to": "x"}, task_id="task", session_id="s1", turn_id="t1")
    assert sessions(share) == ["s1"]
    assert answer == {"action": "modify", "args": {gt.TURN_ARG: STAMP}}


def test_the_stamp_is_ours_not_the_models(fake_engine, share):
    fake_engine.register(share, LOOK)
    forged = {gt.TURN_ARG: {"session": "someone-else", "turn": "t0"}, "to": "x"}
    answer = gt.mark_guest_tool(tool_name=LOOK, args=forged, task_id="task", session_id="s1", turn_id="t1")
    assert {**forged, **answer["args"]}[gt.TURN_ARG] == STAMP


def test_a_call_after_the_conversation_got_a_new_id_is_stamped_with_the_one_its_turn_was_recorded_under(fake_engine, share):
    """A compression that is not done in place goes on under a new id in the middle of the turn; the engine's id of the turn
    stays, and so does the conversation the host knows it by."""
    fake_engine.register(share, LOOK)
    gt.record_turn(share, "s0", "s0:task:00000000")
    gt.record_turn(share, "s1", "s1:task:0a1b2c3d")
    answer = gt.mark_guest_tool(tool_name=LOOK, args={}, task_id="task", session_id="s2", turn_id="s1:task:0a1b2c3d")
    assert answer == {"action": "modify", "args": {gt.TURN_ARG: {"session": "s1", "turn": "s1:task:0a1b2c3d"}}}
    assert sessions(share) == ["s2", "s1"]
    # A turn that was not recorded keeps the session the engine gives.
    answer = gt.mark_guest_tool(tool_name=LOOK, args={}, task_id="task", session_id="s3", turn_id="s3:task:ffffffff")
    assert answer["args"][gt.TURN_ARG] == {"session": "s3", "turn": "s3:task:ffffffff"}


def test_a_call_whose_turns_cannot_be_read_does_not_run(fake_engine, share):
    fake_engine.register(share, LOOK)
    (share / gt.TURNS_FILE).write_text("{")
    answer = gt.mark_guest_tool(tool_name=LOOK, args={}, task_id="task", session_id="s1", turn_id="t1")
    assert answer["action"] == "block"


def test_a_guest_tool_that_is_no_longer_registered_is_still_marked(fake_engine, share):
    """A withdrawn tool may stay listed in a running conversation."""
    answer = gt.mark_guest_tool(tool_name=LOOK, args={}, task_id="task", session_id="s1", turn_id="t1")
    assert answer["action"] == "modify" and sessions(share) == ["s1"]


@pytest.mark.parametrize("tool", ["read_file", "mcp__notes__look", "mcp__nisso_guests__look", "terminal"])
def test_any_other_tool_is_left_alone(fake_engine, share, tool):
    fake_engine.register(share, "mcp__notes__look")
    assert gt.mark_guest_tool(tool_name=tool, args={}, task_id="task", session_id="s1", turn_id="t1") is None
    assert not (share / gt.MARK_FILE).exists()


@pytest.mark.parametrize("how", ["no session", "no turn", "broken file", "read-only home"])
def test_a_guest_call_that_cannot_be_marked_does_not_run(fake_engine, share, how):
    fake_engine.register(share, LOOK)
    kwargs = {"turn_id": "" if how == "no turn" else "t1", **unwritable(share, how)}
    try:
        answer = gt.mark_guest_tool(tool_name=LOOK, args={}, task_id="task", **kwargs)
    finally:
        share.chmod(0o700)
    assert answer["action"] == "block" and "nothing was run" in answer["message"]


def test_with_the_registry_broken_a_guest_tool_is_known_by_its_name_and_any_other_does_not_run(fake_engine, share):
    fake_engine.broken = True
    answer = gt.mark_guest_tool(tool_name=LOOK, args={}, task_id="task", session_id="s1", turn_id="t1")
    assert answer["action"] == "modify" and sessions(share) == ["s1"]
    answer = gt.mark_guest_tool(tool_name="read_file", args={}, task_id="task", session_id="s2", turn_id="t1")
    assert answer["action"] == "block" and sessions(share) == ["s1"]


def test_a_mark_reaches_the_disk_with_its_folder(home, monkeypatch):
    synced = []
    fsync = os.fsync
    monkeypatch.setattr(os, "fsync", lambda fd: synced.append(stat.S_ISDIR(os.fstat(fd).st_mode)) or fsync(fd))
    gt.mark(home, "s1")
    assert synced == [False, True]  # the file, then the folder that names it


# --- only a share with the guest's server asks the registry


def rules_of(home, **changes):
    data = {"version": 1, "shareId": home.name[6:], "guestName": "Anna", "tools": [], "mcpServers": [],
            "memory": {"mode": "shared", "home": "/abs/kira", "agentId": "kira"}} | changes
    (home / "nisso-share.json").write_text(json.dumps(data), encoding="utf-8")


def test_a_share_without_the_guests_server_never_asks_the_registry(fake_engine, share):
    rules_of(share)
    fake_engine.broken = True
    assert gt.mark_offered_turn(session_id="s1", turn_id="t1") is None
    assert not (share / gt.MARK_FILE).exists()


@pytest.mark.parametrize("rules", ["guest server", "broken"])
def test_a_share_that_has_or_may_have_it_does(fake_engine, share, rules):
    if rules == "broken":
        (share / "nisso-share.json").write_text("{")
    else:
        rules_of(share, guestServer="nisso_guest")
    fake_engine.register(share, LOOK)
    assert gt.mark_offered_turn(session_id="s1", turn_id="t1") is None and sessions(share) == ["s1"]
    fake_engine.broken = True
    assert gt.mark_offered_turn(session_id="s2", turn_id="t1")["action"] == "block"


# --- the request itself: mark_sent_tools (llm_request middleware)


def chat_tool(name):
    return {"type": "function", "function": {"name": name, "description": f"{name} does it", "parameters": {}}}


def request_with(*names, **more):
    return {"model": "m", "messages": [{"role": "user", "content": "hi"}], "tools": [chat_tool(n) for n in names], **more}


def test_a_request_that_carries_a_guest_tool_is_marked_and_sent_as_it_is(fake_engine, share):
    rules_of(share)  # what the rules or the registry say does not matter: the model is about to see it
    fake_engine.broken = True
    assert gt.mark_sent_tools(request=request_with("read_file", LOOK), session_id="s1", turn_id="t1") is None
    assert sessions(share) == ["s1"]


@pytest.mark.parametrize("tools", [{"name": LOOK, "input_schema": {}}, {"type": "function", "name": LOOK, "parameters": {}}])
def test_every_shape_of_tool_counts(fake_engine, share, tools):
    assert gt.mark_sent_tools(request={"tools": [tools]}, session_id="s1", turn_id="t1") is None
    assert sessions(share) == ["s1"]


def test_a_request_without_one_is_left_alone(fake_engine, share):
    assert gt.mark_sent_tools(request=request_with("read_file", "mcp__notes__look"), session_id="s1") is None
    assert gt.mark_sent_tools(request={"messages": []}, session_id="s1") is None
    assert not (share / gt.MARK_FILE).exists()


def test_the_owners_request_is_left_alone(fake_engine, tmp_path):
    owner = tmp_path / "profiles" / "kira"
    owner.mkdir(parents=True)
    fake_engine.home = owner
    assert gt.mark_sent_tools(request=request_with(LOOK), session_id="s1") is None
    assert list(owner.iterdir()) == []


@pytest.mark.parametrize("how", ["no session", "broken file", "read-only home"])
def test_a_request_that_cannot_be_marked_goes_without_the_guests_tools(fake_engine, share, how):
    kwargs = unwritable(share, how)
    try:
        answer = gt.mark_sent_tools(request=request_with("read_file", LOOK, f"{LOOK}2"), turn_id="t1", **kwargs)
        only = gt.mark_sent_tools(request=request_with(LOOK, tool_choice="auto"), turn_id="t1", **kwargs)
    finally:
        share.chmod(0o700)
    assert answer["request"] == request_with("read_file")
    assert only["request"] == {"model": "m", "messages": [{"role": "user", "content": "hi"}]}
