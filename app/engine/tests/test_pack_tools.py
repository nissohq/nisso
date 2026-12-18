"""scripts/engine/pack_helpers.py: node, npm and uv shipped in the core pack."""

from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

HELPERS = Path(__file__).resolve().parents[2] / "scripts" / "engine" / "pack_helpers.py"
LOCK = {"packages": {
    "node": {"version": "26.0.0", "artifacts": {"darwin-arm64": {"sha256": "a" * 64}, "linux-x64": {"sha256": "b" * 64}}},
    "npm": {"version": "12.0.0", "artifacts": {"any": {"sha256": "c" * 64}}},
    "uv": {"version": "0.13.5", "artifacts": {"darwin-arm64": {"sha256": "d" * 64}}}}}


def run(*args: object) -> subprocess.CompletedProcess:
    return subprocess.run([sys.executable, "-I", str(HELPERS), *map(str, args)], capture_output=True, text=True, timeout=60)


def store(tmp_path: Path) -> tuple[Path, Path]:
    lock, s = tmp_path / "lock.json", tmp_path / "tools"
    lock.write_text(json.dumps(LOCK))
    for d in ("node-26.0.0-darwin-arm64", "npm-12.0.0-darwin-arm64", "uv-0.13.5-darwin-arm64"):
        (s / d).mkdir(parents=True)
    return lock, s


def test_facts_name_the_pinned_tools(tmp_path):
    lock, s = store(tmp_path)
    r = run("tool-facts", s, lock, "darwin-arm64")
    assert r.returncode == 0, r.stderr
    p = json.loads((s / "facts.json").read_text())["packages"]
    assert p["node"]["artifacts"] == ["a" * 64]
    assert p["npm"]["artifacts"] == ["c" * 64]  # one archive for every platform
    assert p["node"]["env"]["PATH"] == ["{{store}}/node-26.0.0-darwin-arm64/bin"]
    assert p["uv"]["env"] == {}


def test_facts_refuse_a_missing_tool(tmp_path):
    lock, s = store(tmp_path)
    (s / "uv-0.13.5-darwin-arm64").rmdir()
    r = run("tool-facts", s, lock, "darwin-arm64")
    assert r.returncode != 0 and "uv-0.13.5-darwin-arm64 is not in the tool store" in r.stderr


def test_launcher_patch_needs_its_anchor_once(tmp_path):
    f = tmp_path / "tools" / "mcp" / "config.py"
    f.parent.mkdir(parents=True)
    f.write_text('def x():\n    pm.ensure(package)\n    if package == "uv":\n        pass\n')
    assert run("patch-mcp-launcher", tmp_path).returncode == 0
    text = f.read_text()
    assert "is None:\n        pm.ensure(package)\n" in text
    compile(text, "config.py", "exec")
    f.write_text("def x():\n    pass\n")
    r = run("patch-mcp-launcher", tmp_path)  # an engine whose code changed stops the build
    assert r.returncode != 0 and "patch anchor found 0 times" in r.stderr


def test_board_patch_writes_nothing_when_one_place_changed(tmp_path):
    sys.path.insert(0, str(HELPERS.parent))
    try:
        from pack_helpers import BOARD_PATCHES
    finally:
        sys.path.pop(0)
    files: dict[str, str] = {}
    for name, old, _new, times in BOARD_PATCHES:
        files[name] = files.get(name, "") + old * times
    *_, (last, _o, _n, _t) = BOARD_PATCHES
    files[last] = "pass\n"
    for name, text in files.items():
        f = tmp_path / name
        f.parent.mkdir(parents=True, exist_ok=True)
        f.write_text(text)
    r = run("patch-board", tmp_path)
    assert r.returncode != 0 and "patch anchor found 0 times" in r.stderr
    assert {n: (tmp_path / n).read_text() for n in files} == files
    assert not (tmp_path / "hermes_cli" / "nisso_board.py").exists()


def test_the_board_knows_the_apps_names():
    app = HELPERS.parents[2]
    name = json.loads((app / "src" / "shared" / "identity.json").read_text())["name"]
    sys.path.insert(0, str(app / "engine" / "board"))
    try:
        from nisso_board import APP_SERVER, SIGNAL
    finally:
        sys.path.pop(0)
    assert APP_SERVER == f"{name}-goals"  # src/shared/coexist.ts, appMcp
    assert SIGNAL.search(f"Key needed.\n```{name}-signal\n{{}}\n```")  # src/shared/coexist.ts, signalFence
    assert not SIGNAL.search("Is this right?\n```json\n{}\n```")


def test_licences_cover_npm_and_what_it_bundles(tmp_path):
    lock, s = store(tmp_path)
    assert run("tool-facts", s, lock, "darwin-arm64").returncode == 0
    (s / "node-26.0.0-darwin-arm64" / "LICENSE").write_text("node licence")
    (s / "uv-0.13.5-darwin-arm64" / "LICENSE-MIT").write_text("uv licence")
    npm = s / "npm-12.0.0-darwin-arm64" / "lib" / "node_modules" / "npm"
    for d, name in ((npm, "npm"), (npm / "node_modules" / "abc", "abc"), (npm / "node_modules" / "@s" / "d", "@s/d"),
                    (npm / "node_modules" / "abc" / "dist", "inner")):
        d.mkdir(parents=True, exist_ok=True)
        (d / "package.json").write_text(json.dumps({"name": name, "version": "1.0.0", "license": "MIT"}))
    (npm / "node_modules" / "@s" / "d" / "package.json").write_text(
        json.dumps({"name": "@s/d", "version": "1.0.0", "licenses": [{"type": "Apache 2.0"}]}))  # the old form
    (npm / "node_modules" / "abc" / "LICENSE.md").write_text("abc licence")
    out = tmp_path / "rows.json"
    out.write_text("[]")
    assert run("tool-licenses", out, s).returncode == 0
    rows = {r["Name"]: r for r in json.loads(out.read_text())}
    assert set(rows) == {"Node.js", "uv", "npm", "abc (in npm)", "@s/d (in npm)"}
    assert rows["abc (in npm)"]["LicenseText"] == "abc licence"
    assert rows["@s/d (in npm)"]["License"] == "Apache 2.0"
