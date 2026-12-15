"""Task 19: scripts/engine/pack_helpers.py selftest-memory-plugin (the core pack's build-time check)."""

from __future__ import annotations

import shutil
import subprocess
import sys
from pathlib import Path

ENGINE = Path(__file__).resolve().parents[1]
HELPERS = ENGINE.parent / "scripts" / "engine" / "pack_helpers.py"
PACKAGE = ENGINE / "plugins" / "nisso_memory"


def selftest(d: Path) -> subprocess.CompletedProcess:
    return subprocess.run([sys.executable, "-I", str(HELPERS), "selftest-memory-plugin", str(d)],
                          capture_output=True, text=True, timeout=60)


def test_bundled_copy_of_nisso_memory_passes(tmp_path):
    d = tmp_path / "nisso_memory"
    shutil.copytree(PACKAGE, d, ignore=shutil.ignore_patterns("eval", "tests", "__pycache__"))
    r = selftest(d)
    assert r.returncode == 0, r.stderr
    assert "memory plugin ok: nisso_memory" in r.stdout


def test_missing_init_refused(tmp_path):
    d = tmp_path / "p"
    d.mkdir()
    (d / "provider.py").write_text("class P(MemoryProvider):\n    pass\n")
    r = selftest(d)
    assert r.returncode != 0 and "no __init__.py" in r.stderr


def test_no_provider_class_refused(tmp_path):
    d = tmp_path / "p"
    d.mkdir()
    (d / "__init__.py").write_text("def register(ctx):\n    pass\n")
    r = selftest(d)
    assert r.returncode != 0 and "no module defines a MemoryProvider subclass" in r.stderr


def test_attribute_base_and_no_register_ok(tmp_path):
    d = tmp_path / "p"
    d.mkdir()
    (d / "__init__.py").write_text("import agent.memory_provider as mp\nclass P(mp.MemoryProvider):\n    pass\n")
    assert selftest(d).returncode == 0


def test_does_not_import_the_plugin(tmp_path):
    d = tmp_path / "p"
    d.mkdir()
    marker = tmp_path / "imported"
    (d / "__init__.py").write_text(f"open({str(marker)!r}, 'w').close()\ndef register(ctx):\n    pass\n"
                                   "class P(MemoryProvider):\n    pass\n")
    assert selftest(d).returncode == 0 and not marker.exists()


def test_every_module_execs_like_engine_loader_without_exiting(tmp_path):
    """The engine execs every top-level *.py of a provider dir as a submodule (plugin_loader at v0.23.6):
    none may run code at import (the CLI's __main__ once called sys.exit there and killed the engine)."""
    import importlib.util

    pkg = "nisso_loader_probe"
    d = tmp_path / pkg
    shutil.copytree(PACKAGE, d, ignore=shutil.ignore_patterns("eval", "tests", "__pycache__"))
    spec = importlib.util.spec_from_file_location(pkg, d / "__init__.py", submodule_search_locations=[str(d)])
    mod = importlib.util.module_from_spec(spec)
    sys.modules[pkg] = mod
    argv = sys.argv
    sys.argv = ["hermes", "chat"]
    try:
        for f in sorted(d.glob("*.py")):
            if f.name == "__init__.py":
                continue
            s = importlib.util.spec_from_file_location(f"{pkg}.{f.stem}", f)
            m = importlib.util.module_from_spec(s)
            sys.modules[s.name] = m
            s.loader.exec_module(m)  # SystemExit here fails the test
        spec.loader.exec_module(mod)
    finally:
        sys.argv = argv
        for k in [k for k in sys.modules if k == pkg or k.startswith(pkg + ".")]:
            del sys.modules[k]


# ---------- Task 23: the vendored Hindsight provider ----------
LOCK = ENGINE.parent / "scripts" / "engine" / "hindsight-plugin.lock.json"
_ANCHORS = (
    '    paths = [get_hermes_home() / "hindsight" / "config.json"]\n'
    "    if not serves_routed():\n"
    '        paths.append(Path.home() / ".hindsight" / "config.json")\n',
    "    def backup_paths(self):\n"
    "        with contextlib.suppress(Exception):\n"
    '            return [str(Path.home() / ".hindsight")]\n'
    "        return []\n",
)


def helper(*args: str) -> subprocess.CompletedProcess:
    return subprocess.run([sys.executable, "-I", str(HELPERS), *args], capture_output=True, text=True, timeout=60)


def _helpers():
    import importlib.util

    spec = importlib.util.spec_from_file_location("pack_helpers", HELPERS)
    m = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(m)
    return m


def test_hindsight_patch_removes_every_home_path(tmp_path):
    d = tmp_path / "hindsight"
    d.mkdir()
    (d / "__init__.py").write_text("".join(_ANCHORS) + "".join(old for _, old, _ in _helpers().HINDSIGHT_PATCHES[2:]))
    r = helper("patch-hindsight-plugin", str(d))
    assert r.returncode == 0, r.stderr
    text = (d / "__init__.py").read_text()
    # A shared bot's bank: bound once its settings are read, checked before every read and write.
    assert text.count("_nisso_share.may_write(") == 2 and text.count("_nisso_share.may_read(") == 2
    assert "_nisso_share.session_switched(" in text and "_nisso_share.before_compress(self)" in text
    assert "_nisso_share.may_call(self, tool_name)" in text and "_nisso_share.tool_document(self)" in text
    assert "_nisso_share.enforce(self, _home)" in text and "_nisso_share.prompt(self, block)" in text
    assert ".hindsight" not in text.replace("~/.hindsight", "")
    assert "Path.home()" not in text
    assert "Vectorize" in (d / "NOTICE-NISSO").read_text()


def test_hindsight_patch_refuses_a_moved_anchor(tmp_path):
    d = tmp_path / "hindsight"
    d.mkdir()
    (d / "__init__.py").write_text(_ANCHORS[1])  # the config fallback is missing: upstream changed
    r = helper("patch-hindsight-plugin", str(d))
    assert r.returncode != 0
    assert "expected 1" in r.stderr


def test_hindsight_lock_pins_a_commit_and_every_file():
    import json

    lock = json.loads(LOCK.read_text())
    assert len(lock["commit"]) == 40 and lock["license"]["spdx"] == "MIT"
    assert {"__init__.py", "plugin.yaml"} <= set(lock["files"])
    r = helper("hindsight-plugin-files", str(LOCK))
    assert r.returncode == 0, r.stderr
    rows = [line.split() for line in r.stdout.splitlines()]
    assert len(rows) == len(lock["files"]) + 1 and rows[-1][2] == "LICENSE"
    for url, sha, _name in rows:
        assert url.startswith(f"https://raw.githubusercontent.com/vectorize-io/hindsight/{lock['commit']}/")
        assert len(sha) == 64


# ---------- the Hindsight server of the memory pack ----------
def _server_package(d: Path, patches) -> Path:
    """Files with nothing but the anchors, inside code that compiles."""
    for name in {p[0] for p in patches}:
        f = d / name
        f.parent.mkdir(parents=True, exist_ok=True)
        f.write_text("async def f(self, schema):\n            try:\n" if name.startswith("worker") else 'SQL = """\n')
    for name, old, _new, times in patches:
        with (d / name).open("a") as out:
            out.write(old * times + ("                pass\n            finally:\n                pass\n"
                                     if name.startswith("worker") else '"""\n'))
    return d


def test_hindsight_server_patch(tmp_path):
    d = _server_package(tmp_path / "hindsight_api", _helpers().HINDSIGHT_SERVER_PATCHES)
    r = helper("patch-hindsight-server", str(d))
    assert r.returncode == 0, r.stderr
    sql = (d / "engine/db/ops_postgresql.py").read_text()
    assert sql.count("'items_count')::int, 1) > 1), o.created_at") == 3 and "ORDER BY o.created_at" not in sql
    assert "worker_id IS DISTINCT FROM $1" in (d / "worker/poller.py").read_text()
    assert list((d / "worker/__pycache__").glob("poller.*.pyc"))
    assert "Vectorize" in (d / "NOTICE-NISSO").read_text()
    # Not twice: the first patch's anchor is gone.
    assert helper("patch-hindsight-server", str(d)).returncode != 0


def test_the_memory_pack_build_patches_the_server():
    build = (HELPERS.parent / "build-pack.sh").read_text()
    memory = build[build.index("build_memory() {"):build.index("build_memory_local() {")]
    assert memory.index("--require-hashes") < memory.index("patch-hindsight-server")
