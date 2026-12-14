"""Memory-backend measurements and checks for nisse-acceptance.sh (--nisso, --measure). Never run by an agent.

Runs on the core pack's venv Python with PYTHONPATH=<pack>/hermes/hermes-agent (like memory_plugin_smoke.py), under
env -i with a dead proxy: nothing reaches the network unless --api is given. Every path it writes is under --home
(an engine home of the kit) or --out. JSON on stdout.

    memory_measure.py nisso     --home H --embedder none|local [--local-dir D] --runs N --idle S
    memory_measure.py hindsight --url http://127.0.0.1:P --runs N
    memory_measure.py r42       --home H      memory_save, then an accentless Hungarian memory_search finds it
    memory_measure.py r44       --home H      5 nonsense prompts: prefetch injects nothing
    memory_measure.py r46       --home H --local-dir D   local backfill reaches pending 0

The nisso path is the real one: the engine's own loader (plugins.memory.load_memory_provider) gives the bundled
provider; saves and searches are its tool calls, the injection check is its prefetch. Recall on the held-out
eval queries comes from the plugin's eval harness (eval/run.py: the same search and gate code with the corpus'
dates and retractions) and, as a cross-check, from the provider's memory_search over the corpus saved through
memory_save (all rows dated now, superseded rows still live; date-filtered queries are left out there).

Some of the notes and questions are in Hungarian on purpose: the memory must also find inflected, accented and
accentless words of a language that is not English, and must stay silent on nonsense in both.
"""

from __future__ import annotations

import argparse
import json
import math
import os
import subprocess
import sys
import tempfile
import time
import urllib.request
from pathlib import Path


def rss_kb(pid: int | None = None) -> int:
    """Current resident set size of a process in KiB (ps; macOS has no /proc)."""
    out = subprocess.run(["/bin/ps", "-o", "rss=", "-p", str(pid or os.getpid())], capture_output=True, text=True)
    try:
        return int(out.stdout.strip() or 0)
    except ValueError:
        return 0


def pct(xs: list[float], p: float) -> float:
    if not xs:
        return float("nan")
    s = sorted(xs)
    return round(s[max(0, math.ceil(p / 100 * len(s)) - 1)], 2)


def timed(fn, n: int) -> tuple[dict, list]:
    ms, out = [], []
    for i in range(n):
        t = time.perf_counter()
        out.append(fn(i))
        ms.append((time.perf_counter() - t) * 1000)
    return {"n": n, "p50_ms": pct(ms, 50), "p95_ms": pct(ms, 95), "max_ms": round(max(ms), 2) if ms else None}, out


KIT_EVAL = Path(__file__).resolve().parent / "nisso_memory_eval"


def eval_mod(kit_eval: Path = KIT_EVAL):
    """The plugin's eval harness. The core pack ships without eval/ (lean), so the kit carries a copy next to this
    script (nisso_memory_eval/, from app/engine/plugins/nisso_memory/eval). It is loaded as the subpackage
    plugins.memory.nisso_memory.eval, so its relative imports (search, recall, store) are the pack's own code."""
    try:
        from plugins.memory.nisso_memory.eval import run  # noqa: PLC0415 - a pack that still bundles it

        return run
    except ModuleNotFoundError:
        pass
    import importlib.util  # noqa: PLC0415

    import plugins.memory.nisso_memory  # noqa: PLC0415, F401 - the parent package, from the pack

    if not (kit_eval / "__init__.py").is_file() or not (kit_eval / "run.py").is_file():
        raise SystemExit(f"no eval set: copy app/engine/plugins/nisso_memory/eval to {kit_eval}")
    name = "plugins.memory.nisso_memory.eval"
    spec = importlib.util.spec_from_file_location(name, kit_eval / "__init__.py", submodule_search_locations=[str(kit_eval)])
    pkg = importlib.util.module_from_spec(spec)
    sys.modules[name] = pkg
    spec.loader.exec_module(pkg)
    from plugins.memory.nisso_memory.eval import run  # noqa: PLC0415

    return run


def held_out() -> tuple[list[dict], list[dict], list[dict]]:
    """(corpus, all queries, held-out queries): the split the calibration never saw (review C, I4)."""
    run = eval_mod()
    corpus, queries = run.load()
    _tune, held = run.split(queries)
    return corpus, queries, run.subset(queries, held)


def provider(home: Path, embedder: str, local_dir: str | None):
    (home / "nisso_memory").mkdir(parents=True, exist_ok=True)
    (home / "nisso_memory" / "config.json").write_text(json.dumps({"embedder": embedder}))
    if local_dir:
        os.environ["NISSO_MEMORY_LOCAL_DIR"] = local_dir
    else:
        os.environ.pop("NISSO_MEMORY_LOCAL_DIR", None)
    from plugins.memory import load_memory_provider  # noqa: PLC0415

    p = load_memory_provider("nisso_memory")
    if p is None:
        raise SystemExit("the engine's loader returned no nisso_memory provider")
    p.initialize("measure", hermes_home=str(home), agent_context="primary", agent_identity="default", platform="cli")
    return p


def call(p, name: str, args: dict) -> dict:
    return json.loads(p.handle_tool_call(name, args))


def cmd_nisso(a) -> dict:
    home = Path(a.home)
    rss = {"before_import_kb": rss_kb()}
    series: list[tuple[float, str, int]] = []
    t0 = time.perf_counter()
    p = provider(home, a.embedder, a.local_dir)
    ready_ms = (time.perf_counter() - t0) * 1000
    identity = p._identity() or "none"  # noqa: SLF001 - measurement only
    if a.embedder == "local" and identity == "none":
        raise SystemExit("local embedder requested but the provider fell back to FTS only (memory-local missing?)")
    rss["after_init_kb"] = rss_kb()
    # Idle: the provider's warm-up thread runs; sample once a second.
    for i in range(a.idle):
        time.sleep(1)
        series.append((round(time.perf_counter() - t0, 1), "idle", rss_kb()))
    rss["idle_kb"] = series[-1][2] if series else rss["after_init_kb"]
    corpus, queries, held = held_out()
    peak = 0

    def sample(tag: str) -> None:
        nonlocal peak
        r = rss_kb()
        peak = max(peak, r)
        series.append((round(time.perf_counter() - t0, 1), tag, r))

    # The corpus through memory_save (the agent's own tool), then N timed saves of new notes.
    key_of: dict[int, str] = {}
    for row in corpus:
        r = call(p, "memory_save", {"content": row["content"], "tier": row["tier"], "keywords": row.get("keywords") or "",
                                    "allow_duplicate": True})
        if r.get("ok"):
            key_of[int(r["id"])] = row["key"]
    sample("corpus")
    save_lat, _ = timed(lambda i: call(p, "memory_save", {
        "content": f"Mérési jegyzet {i}: a {i}. tételt a {(i % 7) + 1}. napon szállítják a raktárba.",
        "keywords": f"mérés, tétel {i}"}), a.runs)
    sample("saves")
    if identity != "none":
        # The saves embed on a background queue; searches should see vectors, as in a real session.
        deadline = time.time() + 300
        from plugins.memory.nisso_memory import embedders as em  # noqa: PLC0415

        while em.pending_count(p.store, identity) > 0 and time.time() < deadline:
            time.sleep(0.5)
            sample("embedding")
    qs = [q for q in held if not q.get("date")] or held
    search_lat, results = timed(lambda i: call(p, "memory_search", {"query": qs[i % len(qs)]["q"], "limit": 5}), a.runs)
    sample("searches")
    prefetch_lat, _ = timed(lambda i: p.prefetch(qs[i % len(qs)]["q"], session_id="measure"), a.runs)
    sample("prefetch")
    # Provider-path recall@5 over the held-out answerable queries without a date filter.
    hits = []
    for q in [q for q in held if q.get("expect") and not q.get("date")]:
        got = call(p, "memory_search", {"query": q["q"], "limit": 5}).get("results") or []
        keys = {key_of.get(int(r["id"])) for r in got}
        hits.append(len(set(q["expect"]) & keys) / len(q["expect"]))
    db = home / "nisso_memory" / "memory.db"
    p.shutdown()
    # The eval harness on the held-out split (corpus dates, retractions, the calibrated gate).
    run = eval_mod()
    from plugins.memory.nisso_memory.calibration import params_for  # noqa: PLC0415

    emb = run.make_embedder(a.embedder, a.local_dir)
    floor, gate, weights = params_for(emb.identity)
    with tempfile.TemporaryDirectory(dir=home) as tmp:
        store, ids = run.build_store(tmp, corpus, emb)
        try:
            ev = run.evaluate(store, held, emb, gate, floor, weights, ids=ids)
        finally:
            store.close()
    return {
        "mode": f"nisso-{a.embedder}", "identity": identity, "ready_ms": round(ready_ms, 1),
        "rss_kb": {**rss, "active_peak_kb": peak,
                   "overhead_idle_kb": rss["idle_kb"] - rss["before_import_kb"],
                   "overhead_active_kb": peak - rss["before_import_kb"]},
        "rss_series": series,
        "save": save_lat, "search": search_lat, "prefetch": prefetch_lat,
        "recall_heldout": {"recall@5": ev["recall@5"], "mrr": ev["mrr"], "inject_precision": ev["inject_precision"],
                           "nonsense_false_rate": ev["nonsense_false_rate"], "n_queries": len(held),
                           "source": "eval harness (eval/run.py) on the held-out split"},
        "recall_provider_path": {"recall@5": round(sum(hits) / len(hits), 3) if hits else None, "n_queries": len(hits),
                                 "source": "memory_save + memory_search through the engine's loader, no date filters"},
        "db_bytes": db.stat().st_size if db.exists() else 0,
        "searched_sample": results[0] if results else None,
    }


def http(url: str, body: dict | None = None, timeout: float = 120) -> dict:
    req = urllib.request.Request(url, data=None if body is None else json.dumps(body).encode(),
                                 headers={"Content-Type": "application/json"}, method="GET" if body is None else "POST")
    with urllib.request.urlopen(req, timeout=timeout) as r:  # noqa: S310 - loopback only, the kit's own server
        return json.loads(r.read() or b"{}")


def texts(obj) -> list[str]:
    """Every string under a 'text' or 'content' key, anywhere in a recall answer (the shape varies by version)."""
    out: list[str] = []
    if isinstance(obj, dict):
        for k, v in obj.items():
            if k in ("text", "content") and isinstance(v, str):
                out.append(v)
            else:
                out += texts(v)
    elif isinstance(obj, list):
        for v in obj:
            out += texts(v)
    return out


def cmd_hindsight(a) -> dict:
    """Chunks-mode retain (no LLM: HINDSIGHT_API_RETAIN_EXTRACTION_MODE=chunks on the server) of the corpus, then
    recall of the held-out queries. Superseded rows stay (Hindsight has no retraction here); date filters are not
    applied. Fact extraction, which needs an LLM, is not measured."""
    base = a.url.rstrip("/")
    bank = f"measure-{int(time.time())}"
    corpus, _queries, held = held_out()
    retain_url = f"{base}/v1/default/banks/{bank}/memories"
    t = time.perf_counter()
    http(retain_url, {"items": [{"content": r["content"], "document_id": r["key"]} for r in corpus]}, timeout=600)
    bulk_ms = (time.perf_counter() - t) * 1000
    # Ingestion may be asynchronous: wait until a known fact is recallable (max 5 min).
    probe = corpus[0]["content"][:40]
    deadline = time.time() + 300
    while time.time() < deadline:
        got = http(f"{base}/v1/default/banks/{bank}/memories/recall", {"query": corpus[0]["content"]})
        if any(probe[:20] in x for x in texts(got)):
            break
        time.sleep(2)
    retain_lat, _ = timed(lambda i: http(retain_url, {"items": [{
        "content": f"Mérési jegyzet {i}: a {i}. tételt a {(i % 7) + 1}. napon szállítják a raktárba."}]}), a.runs)
    qs = held
    recall_lat, answers = timed(lambda i: http(f"{base}/v1/default/banks/{bank}/memories/recall", {"query": qs[i % len(qs)]["q"]}), a.runs)
    by_key = {r["key"]: r["content"] for r in corpus}
    hits = []
    for q in [q for q in held if q.get("expect")]:
        got = texts(http(f"{base}/v1/default/banks/{bank}/memories/recall", {"query": q["q"]}))[:5]
        found = [k for k in q["expect"] if any(by_key[k][:60] in g or g[:60] in by_key[k] for g in got)]
        hits.append(len(found) / len(q["expect"]))
    return {
        "mode": "hindsight", "bank": bank, "bulk_retain_ms": round(bulk_ms, 1),
        "save": retain_lat, "search": recall_lat,
        "recall_heldout": {"recall@5": round(sum(hits) / len(hits), 3) if hits else None, "n_queries": len(hits),
                           "source": "chunks-mode retain of the corpus, /recall top 5 matched by text, no date filters"},
        "searched_sample": answers[0] if answers else None,
    }


def cmd_r42(a) -> dict:
    p = provider(Path(a.home), "none", None)
    s = call(p, "memory_save", {"content": "A pékség új kemencéje december 3-án érkezik Szegedre.",
                                "keywords": "kemence, szállítás"})
    for k in range(12):  # bm25 needs a small corpus before a strict hit clears the lexical floor
        call(p, "memory_save", {"content": f"Töltelék jegyzet {k}: a {k}. recept {k * 5 + 20} percig sül.",
                                "allow_duplicate": True})
    r = call(p, "memory_search", {"query": "mikor erkezik az uj kemence"})
    p.shutdown()
    ids = [x["id"] for x in r.get("results") or []]
    return {"ok": bool(s.get("ok")) and s.get("id") in ids, "saved": s, "found_ids": ids}


NONSENSE = ["Mi a kedvenc színe egy háromszögnek?", "purple elephant quantum banjo", "Hány lába van a szerdának?",
            "xqzv lorem ipsum dolor", "Ki nyerte a tavalyi holdi focibajnokságot?"]


def cmd_r44(a) -> dict:
    p = provider(Path(a.home), "none", None)
    out = {q: p.prefetch(q, session_id="r44") for q in NONSENSE}
    p.shutdown()
    injected = {q: t for q, t in out.items() if t}
    return {"ok": not injected, "injected": injected}


def cmd_r46(a) -> dict:
    home = Path(a.home)
    p = provider(home, "local", a.local_dir)
    identity = p._identity()  # noqa: SLF001
    if not identity:
        return {"ok": False, "error": "the local embedder did not load"}
    for k in range(20):
        call(p, "memory_save", {"content": f"Helyi beágyazás próba {k}: a {k}. polc a raktár {k % 4}. sorában van.",
                                "allow_duplicate": True})
    from plugins.memory.nisso_memory import embedders as em  # noqa: PLC0415

    deadline = time.time() + 300
    while em.pending_count(p.store, identity) > 0 and time.time() < deadline:
        time.sleep(0.5)
    pending = em.pending_count(p.store, identity)
    p.shutdown()
    return {"ok": pending == 0, "identity": identity, "pending": pending}


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="memory_measure")
    sub = ap.add_subparsers(dest="cmd", required=True)
    n = sub.add_parser("nisso")
    n.add_argument("--home", required=True)
    n.add_argument("--embedder", choices=["none", "local", "api"], default="none")
    n.add_argument("--local-dir")
    n.add_argument("--runs", type=int, default=50)
    n.add_argument("--idle", type=int, default=20)
    h = sub.add_parser("hindsight")
    h.add_argument("--url", required=True)
    h.add_argument("--runs", type=int, default=50)
    for c in ("r42", "r44", "r46"):
        x = sub.add_parser(c)
        x.add_argument("--home", required=True)
        x.add_argument("--local-dir")
    a = ap.parse_args(argv)
    if getattr(a, "home", None) and not Path(a.home).is_absolute():
        raise SystemExit("--home must be absolute")
    res = {"nisso": cmd_nisso, "hindsight": cmd_hindsight, "r42": cmd_r42, "r44": cmd_r44, "r46": cmd_r46}[a.cmd](a)
    print(json.dumps(res, ensure_ascii=False, indent=2))
    return 0 if res.get("ok", True) else 1


if __name__ == "__main__":
    sys.exit(main())
