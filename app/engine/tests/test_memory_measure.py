"""The acceptance kit's measurement helper (scripts/engine/memory_measure.py) against the stubbed the engine: the
provider comes through a `plugins.memory` loader shim, exactly the import path the pack gives it."""

from __future__ import annotations

import importlib.util
import json
import os
import sys
from pathlib import Path

import pytest

ENGINE = Path(__file__).resolve().parents[1]
HELPER = ENGINE.parent / "scripts" / "engine" / "memory_measure.py"


@pytest.fixture()
def measure(tmp_path, monkeypatch):
    """`plugins.memory` as in the pack (hermes-agent/plugins/memory/nisso_memory), with a loader shim."""
    root = tmp_path / "hermes-agent"
    mem = root / "plugins" / "memory"
    mem.mkdir(parents=True)
    (root / "plugins" / "__init__.py").write_text("")
    (mem / "__init__.py").write_text(
        "import importlib\n"
        "def load_memory_provider(name):\n"
        "    return importlib.import_module(f'plugins.memory.{name}.provider').NissoMemoryProvider()\n")
    (mem / "nisso_memory").symlink_to(ENGINE / "plugins" / "nisso_memory")
    for k in [k for k in sys.modules if k == "plugins" or k.startswith("plugins.")]:
        monkeypatch.delitem(sys.modules, k)
    monkeypatch.syspath_prepend(str(root))
    monkeypatch.delenv("NISSO_MEMORY_LOCAL_DIR", raising=False)
    spec = importlib.util.spec_from_file_location("memory_measure", HELPER)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    home = tmp_path / "home"
    home.mkdir()
    return mod, home


def run(mod, argv, capsys) -> tuple[int, dict]:
    code = mod.main(argv)
    return code, json.loads(capsys.readouterr().out)


def test_r42_accentless_search_finds_the_save(measure, capsys):
    mod, home = measure
    code, out = run(mod, ["r42", "--home", str(home)], capsys)
    assert code == 0 and out["ok"], out
    assert (home / "nisso_memory" / "memory.db").exists()


def test_r44_nonsense_injects_nothing(measure, capsys):
    mod, home = measure
    code, out = run(mod, ["r44", "--home", str(home)], capsys)
    assert code == 0 and out == {"ok": True, "injected": {}}


def test_nisso_measurement_reports_latency_rss_and_heldout_recall(measure, capsys):
    mod, home = measure
    code, out = run(mod, ["nisso", "--home", str(home), "--embedder", "none", "--runs", "3", "--idle", "0"], capsys)
    assert code == 0
    assert out["mode"] == "nisso-none" and out["identity"] == "none"
    for k in ("save", "search", "prefetch"):
        assert out[k]["n"] == 3 and out[k]["p50_ms"] <= out[k]["p95_ms"]
    assert out["rss_kb"]["after_init_kb"] > 0
    # The held-out split of the calibration (review C): the same number as eval/README.md's held-out row.
    assert out["recall_heldout"]["recall@5"] == pytest.approx(0.679, abs=1e-3)
    assert out["recall_heldout"]["n_queries"] == 21
    assert 0 <= out["recall_provider_path"]["recall@5"] <= 1
    assert out["db_bytes"] > 0


def test_helpers(measure):
    mod, _home = measure
    assert mod.pct([5, 1, 3, 2, 4], 50) == 3 and mod.pct([5, 1, 3, 2, 4], 95) == 5
    assert mod.texts({"results": [{"text": "a", "meta": {"content": "b"}}, {"x": 1}]}) == ["a", "b"]


def test_relative_home_refused(measure):
    mod, _home = measure
    with pytest.raises(SystemExit):
        mod.main(["r44", "--home", "rel/home"])


def test_report_table_from_raw_files(tmp_path):
    spec = importlib.util.spec_from_file_location("memory_measure_report", HELPER.parent / "memory_measure_report.py")
    rep = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(rep)
    out = tmp_path
    (out / "measure-env.txt").write_text("core_dl=209715200\ncore_disk_kb=716800\nmemory_dl=524288000\nmemory_disk_kb=1536000\n"
                                         "serve_ready_ms=4200\nhs_ready_ms=21000\nruns=50\nidle=30\nllm_key=no\n")
    (out / "rss-off.txt").write_text("1 idle 307200\n2 idle 307200\n")
    lat = {"n": 50, "p50_ms": 1.2, "p95_ms": 3.4, "max_ms": 5.0}
    (out / "measure-nisso-none.json").write_text(json.dumps({
        "mode": "nisso-none", "identity": "none", "ready_ms": 85.0,
        "rss_kb": {"before_import_kb": 20000, "after_init_kb": 41000, "idle_kb": 41000, "active_peak_kb": 52000,
                   "overhead_idle_kb": 21504, "overhead_active_kb": 32000},
        "rss_series": [[0.5, "idle", 41000], [3.0, "searches", 52000]], "save": lat, "search": lat, "prefetch": lat,
        "recall_heldout": {"recall@5": 0.679}, "recall_provider_path": {"recall@5": 0.6}, "db_bytes": 1048576}))
    (out / "measure-hindsight.json").write_text(json.dumps({"mode": "hindsight", "save": lat, "search": lat,
                                                             "recall_heldout": {"recall@5": 0.75}}))
    (out / "rss-hindsight.txt").write_text("1 idle 819200\n2 active 1048576\n")
    (out / "pg0-running-hindsight.txt").write_text("yes\n")
    md = rep.build(out)
    rows = {line.split(" | ")[0].strip("| "): line for line in md.splitlines() if line.startswith("| ")}
    assert set(rows) >= {"off", "nisso-none", "nisso-local", "hindsight"}
    assert "200 MB" in rows["off"] and "300 MB" in rows["off"] and "4.2 s" in rows["off"]
    # nisso-none downloads nothing beyond the core; its idle RSS is the baseline plus the provider overhead.
    assert rows["nisso-none"].split(" | ")[1] == "200 MB" and "321 MB" in rows["nisso-none"] and "0.679" in rows["nisso-none"]
    assert "SKIPPED" in rows["nisso-local"]
    assert "700 MB" in rows["hindsight"] and "| yes |" in rows["hindsight"] and "0.750" in rows["hindsight"]
    assert "Nisso auto-retain" in md and "SKIPPED (no LLM" in md


def test_eval_from_the_kit_copy_when_the_pack_prunes_it(tmp_path, monkeypatch):
    """The core pack ships nisso_memory without eval/ (lean): the kit's own copy (nisso_memory_eval/ next to the
    helper) is loaded as plugins.memory.nisso_memory.eval, on the pack's search/recall/store code."""
    import shutil

    root = tmp_path / "hermes-agent"
    mem = root / "plugins" / "memory"
    mem.mkdir(parents=True)
    (root / "plugins" / "__init__.py").write_text("")
    (mem / "__init__.py").write_text("")
    shutil.copytree(ENGINE / "plugins" / "nisso_memory", mem / "nisso_memory", ignore=shutil.ignore_patterns("eval", "__pycache__"))
    assert not (mem / "nisso_memory" / "eval").exists()
    kit_eval = tmp_path / "kit" / "nisso_memory_eval"
    shutil.copytree(ENGINE / "plugins" / "nisso_memory" / "eval", kit_eval, ignore=shutil.ignore_patterns("__pycache__"))
    for k in [k for k in sys.modules if k == "plugins" or k.startswith("plugins.")]:
        monkeypatch.delitem(sys.modules, k)
    monkeypatch.syspath_prepend(str(root))
    spec = importlib.util.spec_from_file_location("memory_measure", HELPER)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    run = mod.eval_mod(kit_eval)
    assert Path(run.__file__).resolve() == (kit_eval / "run.py").resolve()
    assert sys.modules["plugins.memory.nisso_memory.search"].__file__.startswith(str(mem))
    corpus, queries = run.load()
    assert corpus and queries
    with pytest.raises(SystemExit, match="no eval set"):
        for k in [k for k in sys.modules if k.startswith("plugins.memory.nisso_memory.eval")]:
            del sys.modules[k]
        mod.eval_mod(tmp_path / "nowhere")
