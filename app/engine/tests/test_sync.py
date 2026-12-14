"""Two-machine memory replication (spec 2026-12-12 §7.2): uids, changes / apply, the merge rules, the guards."""

from __future__ import annotations

import json
import shutil
import sqlite3
import subprocess
import sys
from pathlib import Path

import pytest

from nisso_memory import digest as dg
from nisso_memory import guards
from nisso_memory import store as st
from nisso_memory import sync as sy
from nisso_memory.config import Config

PKG = Path(__file__).resolve().parents[1] / "plugins" / "nisso_memory"
MAIN = PKG / "__main__.py"


class Machine:
    def __init__(self, home: Path, origin: str, clock):
        self.home, self.origin = home, origin
        self.store = st.Store(st.db_path(home), now=clock, tz=clock.tz)
        self.sent = 0

    def push(self) -> list[dict]:
        out = []
        while True:
            r = sy.changes(self.store, self.sent, self.origin, limit=3)
            out += r["items"]
            self.sent = r["seq"]
            if not r["more"]:
                return out

    def live(self, agent="a") -> list[str]:
        return sorted(r["content"] for r in self.store.list_memories(agent, limit=500))


@pytest.fixture
def two(tmp_path, clock):
    (tmp_path / "mac").mkdir()
    (tmp_path / "vps").mkdir()
    mac, vps = Machine(tmp_path / "mac", "mac-1", clock), Machine(tmp_path / "vps", "vps-1", clock)
    yield mac, vps
    mac.store.close()
    vps.store.close()


def sync_both(mac: Machine, vps: Machine, rounds: int = 4) -> None:
    """Exchange until neither side has anything new (the hub is a pass-through here)."""
    for _ in range(rounds):
        a, b = mac.push(), vps.push()
        if not a and not b:
            return
        sy.apply(vps.store, a, vps.origin)
        sy.apply(mac.store, b, mac.origin)
    raise AssertionError("did not settle")


FACT = "A tulajdonos lányát Lilinek hívják, és szeptemberben kezdi az iskolát."


def test_new_rows_get_uid_and_seq(two):
    mac, _ = two
    r = guards.save(mac.store, "a", "Az iroda kódja 4412, a hátsó ajtóhoz kell.")
    row = mac.store.get(r.id)
    assert len(row["uid"]) == 32 and row["sync_seq"] == 1
    mac.store.add_daily_log("a", "Megjött a liszt.")
    items = mac.push()
    assert [i["t"] for i in items] == ["memory", "log", "memory"]
    assert {i["origin"] for i in items} == {"mac-1"}
    assert items[2]["log_uid"] == items[1]["uid"]
    assert mac.push() == []


def test_applied_rows_are_not_sent_back(two):
    mac, vps = two
    guards.save(mac.store, "a", "A pékség új árlistája januártól él.")
    res = sy.apply(vps.store, mac.push(), vps.origin)
    assert res["applied"] == 1
    assert vps.push() == []
    assert vps.live() == ["A pékség új árlistája januártól él."]
    # Applying the same again changes nothing.
    again = sy.changes(mac.store, 0, mac.origin)["items"]
    assert sy.apply(vps.store, again, vps.origin)["unchanged"] == 1


def test_same_fact_learned_apart_ends_as_one_live_row(two, clock):
    mac, vps = two
    guards.save(mac.store, "a", FACT)
    clock.advance(60)
    guards.save(vps.store, "a", FACT.replace("Lilinek", "Lilinek ").strip())
    sync_both(mac, vps)
    assert mac.live() == vps.live() == [FACT]
    kept = {r["uid"] for r in mac.store.list_memories("a")}
    assert kept == {r["uid"] for r in vps.store.list_memories("a")}
    # The later copy (the VPS's) is the one taken back, on both.
    assert vps.store.query("SELECT origin FROM memories WHERE retracted_at IS NULL")[0]["origin"] == "mac-1"


def test_similar_fact_learned_apart_is_deduped(two, clock):
    mac, vps = two
    guards.save(vps.store, "a", "A szegedi malom szállítja a lisztet minden kedden reggel hétkor.")
    clock.advance(10)
    guards.save(mac.store, "a", "A szegedi malom szállítja a lisztet minden kedden reggel hétkor!")
    sync_both(mac, vps)
    assert len(mac.live()) == len(vps.live()) == 1
    assert mac.live() == vps.live()


def test_retraction_wins_over_a_later_edit(two, clock):
    mac, vps = two
    rid = guards.save(mac.store, "a", "A raktár kulcsa Péternél van.").id
    sync_both(mac, vps)
    vid = vps.store.query("SELECT id FROM memories")[0]["id"]
    assert mac.store.retract(rid, "a") == "retracted"
    clock.advance(100)
    assert vps.store.update(vid, content="A raktár kulcsa Annánál van.")
    sync_both(mac, vps)
    for m in (mac, vps):
        row = m.store.query("SELECT * FROM memories")[0]
        assert row["retracted_at"] is not None and row["content"] == "A raktár kulcsa Annánál van."


def test_later_edit_wins_and_old_text_is_kept(two, clock):
    mac, vps = two
    rid = guards.save(mac.store, "a", "A heti megbeszélés kedden van.").id
    sync_both(mac, vps)
    vid = vps.store.query("SELECT id FROM memories")[0]["id"]
    clock.advance(10)
    vps.store.update(vid, content="A heti megbeszélés szerdán van.")
    clock.advance(10)
    mac.store.update(rid, content="A heti megbeszélés csütörtökön van.", tier="hot")
    sync_both(mac, vps)
    assert mac.live() == vps.live() == ["A heti megbeszélés csütörtökön van."]
    old = [r["content"] for r in vps.store.versions(vid)]
    assert "A heti megbeszélés szerdán van." in old


def test_vector_travels_and_fills_only_a_missing_one(two):
    mac, vps = two
    rid = guards.save(mac.store, "a", "A számlázó neve Kati.").id
    sync_both(mac, vps)
    assert mac.store.set_embedding(rid, b"\x01\x02\x03\x04", "local:x", expect_content="A számlázó neve Kati.")
    sync_both(mac, vps)
    row = vps.store.query("SELECT embedding, embedding_model FROM memories")[0]
    assert (bytes(row["embedding"]), row["embedding_model"]) == (b"\x01\x02\x03\x04", "local:x")
    vid = vps.store.query("SELECT id FROM memories")[0]["id"]
    vps.store.set_embedding(vid, b"\x09\x09", "api:y", expect_content="A számlázó neve Kati.")
    sync_both(mac, vps)
    assert bytes(mac.store.get(rid)["embedding"]) == b"\x01\x02\x03\x04"


def test_log_and_its_searchable_copy_travel_linked(two):
    mac, vps = two
    mac.store.add_daily_log("a", "Leadtuk a pályázatot.")
    sync_both(mac, vps)
    logs = vps.store.query("SELECT * FROM daily_logs")
    assert len(logs) == 1
    link = vps.store.query("SELECT m.content FROM daily_log_memory k JOIN memories m ON m.id = k.memory_id")
    assert len(link) == 1 and "Leadtuk a pályázatot." in link[0]["content"]


def test_one_digest_per_day_the_earlier_stays(two, clock):
    mac, vps = two
    vps.store.add_daily_log("a", "VPS összefoglaló.", date="2026-12-09", kind="digest")
    clock.advance(30)
    mac.store.add_daily_log("a", "Mac összefoglaló.", date="2026-12-09", kind="digest")
    sync_both(mac, vps)
    for m in (mac, vps):
        rows = m.store.query("SELECT content FROM daily_logs WHERE kind = 'digest'")
        assert [r["content"] for r in rows] == ["VPS összefoglaló."]
    assert mac.store.meta_get("digest:a:2026-12-09") is not None


def test_bad_items_are_counted_not_applied(two):
    _, vps = two
    res = sy.apply(vps.store, [{"t": "memory", "uid": "x"}, "nope", {"t": "other"},
                              {"t": "memory", "uid": "a" * 32, "origin": "m", "agent_id": "a", "content": "ok",
                               "tier": "nope", "source": "agent", "created_at": 1}], vps.origin)
    assert res["applied"] == 0 and len(res["errors"]) == 4
    assert vps.store.query("SELECT count(*) n FROM memories")[0]["n"] == 0


def test_daily_jobs_stay_off_while_the_vps_runs_them(two, clock, fake_aux):
    mac, _ = two
    for t in ("Egy.", "Kettő."):
        mac.store.add_daily_log("a", t, date="2026-12-09")
    mac.store.meta_set(sy.DAILY_OFF_META, str(clock.t + 3600))
    cfg = Config()
    assert dg.run_daily(mac.store, "a", clock.t, clock.tz, cfg, fake_aux) == {"digests": [], "cooled": 0}
    assert fake_aux.calls == []
    clock.advance(3601)
    fake_aux.queue("Összefoglaló.")
    assert dg.run_daily(mac.store, "a", clock.t, clock.tz, cfg, fake_aux)["digests"] == ["2026-12-09"]


def _v2_db(path: Path) -> None:
    """A version 2 database (before uids), with two memories and a log entry."""
    c = sqlite3.connect(path)
    for schema in st._MIGRATIONS[:2]:  # noqa: SLF001
        for stmt in schema:
            c.execute(stmt)
    c.execute("PRAGMA user_version = 2")
    c.execute("INSERT INTO meta(key, value) VALUES ('db_id', 'abc123')")
    for i, text in enumerate(("Első tény.", "Második tény.")):
        c.execute("INSERT INTO memories(agent_id, content, created_at, accessed_at) VALUES ('a', ?, ?, ?)",
                  (text, 1000 + i, 1000 + i))
    c.execute("INSERT INTO daily_logs(agent_id, date, content, created_at) VALUES ('a', '2026-12-01', 'Napló.', 900)")
    c.commit()
    c.close()


def test_migration_gives_both_copies_of_a_seeded_db_the_same_uids(tmp_path, clock):
    a, b = tmp_path / "a" / "nisso_memory", tmp_path / "b" / "nisso_memory"
    a.mkdir(parents=True)
    b.mkdir(parents=True)
    _v2_db(a / "memory.db")
    shutil.copy(a / "memory.db", b / "memory.db")
    sa, sb = st.Store(a / "memory.db", now=clock), st.Store(b / "memory.db", now=clock)
    try:
        assert sa.schema_version == sb.schema_version == 3
        ua = [r["uid"] for r in sa.query("SELECT uid FROM memories ORDER BY id")]
        assert ua == [r["uid"] for r in sb.query("SELECT uid FROM memories ORDER BY id")] and len(set(ua)) == 2
        assert sy.head(sa) == 3
        assert len(sy.changes(sa, 0, "mac-1")["items"]) == 3
        # Exchanging the seeded rows changes nothing on either side.
        res = sy.apply(sb, sy.changes(sa, 0, "mac-1")["items"], "vps-1")
        assert res["applied"] == 0 and res["unchanged"] == 3
    finally:
        sa.close()
        sb.close()


def cli(*args):
    p = subprocess.run([sys.executable, "-I", str(MAIN), *map(str, args)], capture_output=True, text=True, timeout=60)
    return p.returncode, json.loads(p.stdout.strip().splitlines()[-1])


def test_cli_changes_apply_jobs(tmp_path):
    mac, vps = tmp_path / "mac", tmp_path / "vps"
    mac.mkdir()
    vps.mkdir()
    out = tmp_path / "out.jsonl"
    rc, r = cli("changes", "--home", vps, "--since", 0, "--origin", "vps-1", "--out", out)
    assert rc == 0 and r["exists"] is False and r["count"] == 0
    subprocess.run([sys.executable, "-I", str(MAIN), "save", "--home", str(mac)], input=FACT, text=True, check=True,
                   capture_output=True)
    rc, r = cli("changes", "--home", mac, "--since", 0, "--origin", "mac-1", "--out", out)
    assert rc == 0 and r["count"] == 1 and r["seq"] == 1 and r["head"] == 1 and r["db_id"]
    rc, r = cli("apply", "--home", vps, "--jsonl", out, "--self", "vps-1")
    assert rc == 0 and r["applied"] == 1
    rc, r = cli("changes", "--home", vps, "--since", 0, "--origin", "vps-1", "--out", out)
    assert r["count"] == 0
    rc, r = cli("jobs", "--home", vps, "--off-until", 123)
    assert rc == 0 and r["exists"] is True
    rc, r = cli("apply", "--home", vps, "--jsonl", out, "--self", "bad origin!")
    assert rc == 1 and r["ok"] is False


def test_cli_memfile_writes_only_what_it_read(tmp_path):
    import hashlib

    home = tmp_path / "h"
    home.mkdir()
    text = tmp_path / "t.md"
    text.write_text("Első\n§\nMásodik", encoding="utf-8")
    empty = hashlib.sha256(b"").hexdigest()
    rc, r = cli("memfile", "--home", home, "--name", "MEMORY.md", "--text-file", text, "--expect-sha256", empty)
    assert rc == 0 and r["ok"]
    f = home / "memories" / "MEMORY.md"
    assert f.read_text(encoding="utf-8") == "Első\n§\nMásodik"
    rc, r = cli("memfile", "--home", home, "--name", "MEMORY.md", "--text-file", text, "--expect-sha256", empty)
    assert rc == 1 and r["error"] == "changed" and r["sha256"] == hashlib.sha256(f.read_bytes()).hexdigest()
    rc, r = cli("memfile", "--home", home, "--name", "SOUL.md", "--text-file", text, "--expect-sha256", empty)
    assert rc == 1 and r["ok"] is False


# -- imported rows (an import from another install, `import --exact-duplicates`) --------------------------------------

def cli_ok(*args) -> dict:
    code, out = cli(*args)
    assert code == 0, out
    return out


def write_rows(path: Path, rows: list[dict]) -> Path:
    path.write_text("".join(json.dumps(r, ensure_ascii=False) + "\n" for r in rows), encoding="utf-8")
    return path


def test_imported_rows_travel_once_and_a_repeated_import_adds_none(tmp_path):
    facts = ["A pékség új árlistája januártól él.", "Two lines of one fact\u0085kept as they were", "Word " * 12_000]
    rows = write_rows(tmp_path / "in.jsonl", [{"content": f, "created_at": 1_700_000_000 + i} for i, f in enumerate(facts)])
    mac, vps = tmp_path / "mac", tmp_path / "vps"
    mac.mkdir()
    vps.mkdir()

    def run_import(home: Path) -> dict:
        return cli_ok("import", "--home", home, "--agent", "a", "--jsonl", rows, "--exact-duplicates")

    assert run_import(mac)["imported"] == 3
    sent = tmp_path / "sent.jsonl"
    out = cli_ok("changes", "--home", mac, "--since", 0, "--origin", "mac-1", "--out", sent)
    assert out["count"] == 3
    items = [json.loads(line) for line in sent.read_text(encoding="utf-8").split("\n") if line]
    assert len({i["uid"] for i in items}) == 3 and [i["seq"] for i in items] == [1, 2, 3]
    got = cli_ok("apply", "--home", vps, "--jsonl", sent, "--self", "vps-1")
    assert (got["applied"], got["errors"]) == (3, [])
    # The same import again adds nothing, on the machine it ran on and on the other.
    for home in (mac, vps):
        again = run_import(home)
        assert (again["imported"], again["duplicates"]) == (0, 3)
    assert cli_ok("changes", "--home", mac, "--since", out["seq"], "--origin", "mac-1", "--out", sent)["count"] == 0
    assert cli_ok("changes", "--home", vps, "--since", 0, "--origin", "vps-1", "--out", sent)["count"] == 0


@pytest.mark.parametrize("is_imported_first", [True, False])
def test_an_imported_fact_that_is_only_similar_to_one_of_the_other_machine_stays(two, clock, is_imported_first):
    mac, vps = two
    monday = "A szegedi malom szállítja a lisztet a pékségnek minden héten reggel hétkor hétfőn."
    sunday = monday.replace("hétfőn", "vasárnap")
    both = [lambda: guards.save(mac.store, "a", monday, source="import", exact_only=True),
            lambda: guards.save(vps.store, "a", sunday)]
    assert [d["match"] for d in guards.find_duplicates(monday, [{"id": 1, "content": sunday, "tier": "warm", "created_at": 1}])] == ["similar"]
    for save in both if is_imported_first else reversed(both):
        assert save().ok
        clock.advance(60)
    sync_both(mac, vps)
    assert mac.live() == vps.live() == sorted([monday, sunday])


def test_an_imported_fact_that_the_other_machine_has_word_for_word_ends_as_one_live_row(two, clock):
    mac, vps = two
    guards.save(vps.store, "a", FACT)
    clock.advance(60)
    guards.save(mac.store, "a", FACT, source="import", exact_only=True)
    sync_both(mac, vps)
    assert mac.live() == vps.live() == [FACT]
