"""Build helpers for scripts/engine/build-pack.sh. Run with an interpreter in isolated mode (-I).

This file never imports the engine or Hindsight code: it only reads TOML/JSON and
installed distribution metadata (importlib.metadata over a path, no imports of
the packages themselves) and writes files into the pack being built.

Subcommands:
  dist-info  <pyproject.toml> <repo_dir>          PEP 621 metadata for the source-layout repo
  stamp      <out.json> <commit> <epoch> <tag>     install-stamp.json (updateMechanism: external)
  manifest   <out.json> <commit> <py_rel> <site_rel> <entries...>
  launcher   <out> <name> <module:func> <py_rel> <repo_rel> <site_rel>
  licenses   <out.json> <site-packages>            pip-licenses style JSON for notices.mjs
  models-plan <models.json>                        "<url> <sha256> <size> <dest>" per pinned model file
                                                   (hindsight-models.json, memory-local-models.json)
  models-meta <hindsight-models.json> <models_dir> <out.json>
                                                   HF cache refs/.no_exist + licence rows for notices.mjs --model
  selftest-memory-plugin <plugin_dir>              a bundled engine memory provider is discoverable (static
                                                   checks only, nothing imported) and this Python's sqlite3 has FTS5
  selftest-backend-plugin <plugin_dir>             a bundled engine plugin of kind backend is one that the engine
                                                   loads by itself (static checks only)
"""
from __future__ import annotations

import ast
import hashlib
import json
import os
import re
import sqlite3
import shlex
import sys
import tomllib
from datetime import UTC, datetime
from importlib import metadata
from pathlib import Path


def dist_info(pyproject: str, repo: str) -> None:
    """Mirror of upstream scripts/build/agent.py write_metadata (source layout has no wheel)."""
    project = tomllib.loads(Path(pyproject).read_text(encoding="utf-8-sig"))["project"]
    dist = re.sub(r"[-_.]+", "_", project["name"])
    info = Path(repo) / f"{dist}-{project['version']}.dist-info"
    info.mkdir(parents=True, exist_ok=True)
    lines = ["Metadata-Version: 2.3", f"Name: {project['name']}", f"Version: {project['version']}"]
    for key, header in (("description", "Summary"), ("requires-python", "Requires-Python")):
        if key in project:
            lines.append(f"{header}: {project[key]}")
    lines.extend(f"Requires-Dist: {req}" for req in project.get("dependencies", []))
    for extra, reqs in project.get("optional-dependencies", {}).items():
        extra = re.sub(r"[-_.]+", "-", extra).lower()
        lines.append(f"Provides-Extra: {extra}")
        for req in reqs:
            requirement, _, marker = req.partition(";")
            cond = f"({marker.strip()}) and " if marker else ""
            lines.append(f"Requires-Dist: {requirement.strip()}; {cond}extra == '{extra}'")
    (info / "METADATA").write_text("\n".join(lines) + "\n", encoding="utf-8")
    scripts = project.get("scripts", {})
    text = "[console_scripts]\n" + "\n".join(f"{k} = {v}" for k, v in scripts.items()) + "\n"
    (info / "entry_points.txt").write_text(text, encoding="utf-8")
    (info / "INSTALLER").write_text("nisso-engine-pack\n", encoding="utf-8")


def stamp(out: str, commit: str, epoch: str, tag: str) -> None:
    """The fields of upstream scripts/write_install_stamp.py (schema 2) for a sealed CLI runtime.

    No ``payload`` key, and ``distribution`` is not ``desktop-app``: either makes the engine treat the tree as a desktop
    bundle, and boot then symlinks ~/.local/bin/hermes* into it (hermes_cli/_launchers.py:919-929, 1127-1138; Task 15
    audit F2). ``distribution: "nisso-engine"`` only names the steward in the engine's messages (update_channel.py:321,
    steward.py:222; version_info.py:194-196 reports any other value as none). updateMechanism 'external' makes
    expose_cli skip ("externally-owned"), and the tree has no .git, so no update path applies (update_channel.py:320,
    source_check.py:268). The app, not the engine, replaces this tree.
    """
    base = tag[1:] if tag.startswith("v") else tag
    data = {
        "schemaVersion": 2,
        "commit": commit,
        "commitDate": int(epoch),
        "branch": None,
        "builtAt": datetime.now(UTC).isoformat(),
        "dirty": False,
        "source": "ci",
        "distribution": "nisso-engine",
        "updateMechanism": "external",
        "baseVersion": base,
        "displayVersion": base,
        "distance": 0,
        "tag": tag,
    }
    Path(out).write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")


def manifest(out: str, commit: str, py_rel: str, site_rel: str, *entries: str) -> None:
    """Mirror of upstream scripts/build/agent.py assemble() for a 'contained' payload."""
    commands = {name: f"bin/{name}" for name in entries}
    data = {
        "schema": 1, "target": os.environ.get("NISSO_PACK_PLATFORM", "darwin-arm64"), "repo": "hermes-agent", "venv": "venv", "store": "tools",
        "launchers": list(entries),
        "runtime": {"repoDir": "hermes-agent", "toolsDir": "tools", "storePython": py_rel,
                    "sitePackages": site_rel, "commands": commands},
        "ref": commit,
    }
    Path(out).write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")


def launcher(out: str, name: str, entry: str, py_rel: str, repo_rel: str, site_rel: str) -> None:
    """Upstream scripts/build/launchers.py posix_launcher, with two engine-pack changes:

    1. it refuses to run without HERMES_HOME, so the pack can never fall back to the default ~/.hermes;
    2. no PYTHONPYCACHEPREFIX under the real $HOME: bytecode is baked at build time and
       PYTHONDONTWRITEBYTECODE keeps the pack (and $HOME/.cache) unwritten.
    """
    module, func = entry.split(":", 1)
    for v in (module, func, name):
        if not re.fullmatch(r"[A-Za-z0-9_.-]+", v):
            raise SystemExit(f"bad launcher value: {v}")
    code = (f"import os, site, sys; sys.argv[0]={name!r}; "
            "site.addsitedir(os.environ['ENGINE_SITE']); "
            f"from {module} import {func}; sys.exit({func}())")
    text = f'''#!/bin/sh
# Engine engine-pack launcher (generated by scripts/engine/build-pack.sh; mirrors upstream
# scripts/build/launchers.py). The built-in engine always runs with its own HERMES_HOME.
set -eu
self="$0"
while [ -L "$self" ]; do
    target="$(readlink "$self")"
    case "$target" in
        /*) self="$target" ;;
        *) self="$(dirname "$self")/$target" ;;
    esac
done
root="$(cd "$(dirname "$self")/.." && pwd)"
if [ -z "${{HERMES_HOME:-}}" ]; then
    printf '%s\\n' '{name}: HERMES_HOME is not set; the engine pack never uses the default engine home.' >&2
    exit 2
fi
PYTHON="$root"/{shlex.quote(py_rel)}
REPO="$root"/{shlex.quote(repo_rel)}
SITE="$root"/{shlex.quote(site_rel)}
[ -x "$PYTHON" ] || {{ printf '%s\\n' 'Bundled interpreter missing; reinstall the engine pack.' >&2; exit 2; }}
unset PYTHONPATH PYTHONHOME PYTHONPYCACHEPREFIX
export PYTHONPATH="$REPO:$SITE"
export ENGINE_SITE="$SITE"
export PYTHONDONTWRITEBYTECODE=1
if [ "${{1-}}" = --run-module ]; then
    case "${{2-}}" in
        ""|[!A-Za-z_]*|*[!A-Za-z0-9_.]*) printf '%s\\n' '{name}: --run-module needs a module' >&2; exit 2 ;;
    esac
    module=$2
    shift 2
    exec "$PYTHON" -P -c "import os, sys, runpy; import site; site.addsitedir(os.environ['ENGINE_SITE']); runpy.run_module('$module', run_name='__main__', alter_sys=True)" "$@"
fi
exec "$PYTHON" -P -c {shlex.quote(code)} "$@"
'''
    p = Path(out)
    p.write_text(text, encoding="utf-8")
    p.chmod(0o755)


SHARED_LIB = re.compile(r"\.(dylib|so)(\.[\d.]+)?$")
LICENSE_FILE = re.compile(r"(^|/)(LICEN[CS]E|COPYING|NOTICE|AUTHORS)[^/]*$", re.I)


def classify_text(text: str) -> str:
    """A licence id from a LICENSE file's wording, for dists whose metadata names none (License-File only)."""
    t = " ".join(text.split())
    if "GNU AFFERO GENERAL PUBLIC LICENSE" in t.upper():
        return "AGPL-3.0"
    if "GNU LESSER GENERAL PUBLIC LICENSE" in t.upper():
        return "LGPL"
    if "GNU GENERAL PUBLIC LICENSE" in t.upper():
        return "GPL"
    if "Apache License" in t and "Version 2.0" in t:
        return "Apache-2.0"
    if "Permission is hereby granted, free of charge" in t:
        return "MIT"
    if "Redistribution and use in source and binary forms" in t:
        return "BSD-3-Clause" if "Neither the name" in t or "names of its contributors" in t else "BSD-2-Clause"
    if "Mozilla Public License" in t and "2.0" in t:
        return "MPL-2.0"
    if "Permission to use, copy, modify, and/or distribute this software" in t:
        return "ISC"
    return "UNKNOWN"


def licenses(out: str, site: str) -> None:
    """pip-licenses --format=json --with-license-file shape, read from dist-info metadata only."""
    rows = []
    seen = set()
    for d in metadata.distributions(path=[site]):
        name = d.metadata["Name"]
        if not name or name.lower() in seen:
            continue
        seen.add(name.lower())
        lic = (d.metadata.get("License-Expression") or "").strip()
        if not lic:
            classifiers = [c.split(" :: ")[-1] for c in d.metadata.get_all("Classifier") or []
                           if c.startswith("License :: ") and c != "License :: OSI Approved"]
            raw = (d.metadata.get("License") or "").strip()
            if classifiers:
                lic = "; ".join(sorted(set(classifiers)))
            elif raw and "\n" not in raw and len(raw) < 100:
                lic = raw
            else:
                lic = "UNKNOWN"
        texts = []
        for f in d.files or []:
            if LICENSE_FILE.search(str(f)):
                try:
                    texts.append(Path(d.locate_file(f)).read_text(encoding="utf-8", errors="replace"))
                except OSError:
                    pass
        if lic == "UNKNOWN" and texts:
            lic = classify_text(texts[0])
        # Shared libraries the wheel bundles (delocate's .dylibs/, auditwheel's .libs/): the gate checks their names.
        libs = sorted({Path(str(f)).name for f in d.files or [] if SHARED_LIB.search(Path(str(f)).name)})
        # One rule-separated section per licence file: the gate classifies each section on its own.
        rows.append({"Name": name, "Version": d.version, "License": lic,
                     "LicenseText": ("\n\n" + "-" * 80 + "\n\n").join(texts) if texts else None,
                     "BundledLibs": libs})
    rows.sort(key=lambda r: r["Name"].lower())
    Path(out).write_text(json.dumps(rows, indent=1) + "\n", encoding="utf-8")


# ---------- bundled models (hindsight-models.json) ----------
def _model_files(spec: dict):
    """(url, sha256, size, path under the pack's models dir) for every pinned file."""
    for m in spec.get("hfHub", []):
        org, name = m["repo"].split("/")
        for f in m["files"]:
            yield (f"https://huggingface.co/{m['repo']}/resolve/{m['revision']}/{f['path']}", f["sha256"], f["size"],
                   f"hf-hub/models--{org}--{name}/snapshots/{m['revision']}/{f['path']}")
    for m in spec.get("flashrank", []):
        for f in m["files"]:
            yield (f"https://huggingface.co/{m['repo']}/resolve/{m['revision']}/{f['path']}", f["sha256"], f["size"],
                   f"flashrank/{m['model']}/{f.get('as') or Path(f['path']).name}")
    for m in spec.get("tiktoken", []):
        for f in m["files"]:
            yield (m["url"], f["sha256"], f["size"], f"tiktoken/{f['as']}")
    for m in spec.get("plain", []):  # memory-local-models.json: copied as-is, named `as`
        for f in m["files"]:
            if not re.fullmatch(r"[A-Za-z0-9_.-]+", f["as"]):
                raise SystemExit(f"bad file name: {f['as']}")
            yield (f"https://huggingface.co/{m['repo']}/resolve/{m['revision']}/{f['path']}", f["sha256"], f["size"],
                   f["as"])


def models_plan(spec_file: str) -> None:
    """One line per file: <url> <sha256> <size> <relative destination>."""
    for row in _model_files(json.loads(Path(spec_file).read_text(encoding="utf-8"))):
        print(*row)


def models_meta(spec_file: str, models_dir: str, out: str) -> None:
    """The HF cache metadata (refs/main = the pinned revision, the .no_exist markers) and the licence rows."""
    here = Path(spec_file).parent
    spec = json.loads(Path(spec_file).read_text(encoding="utf-8"))
    for m in spec.get("hfHub", []):
        org, name = m["repo"].split("/")
        root = Path(models_dir) / "hf-hub" / f"models--{org}--{name}"
        (root / "refs").mkdir(parents=True, exist_ok=True)
        (root / "refs" / "main").write_text(m["revision"], encoding="utf-8")
        for n in m.get("noExist", []):
            (root / ".no_exist" / m["revision"]).mkdir(parents=True, exist_ok=True)
            (root / ".no_exist" / m["revision"] / n).write_bytes(b"")
    rows = []
    for m in [*spec.get("hfHub", []), *spec.get("flashrank", []), *spec.get("tiktoken", []), *spec.get("plain", [])]:
        texts = [(here / t).read_text(encoding="utf-8") for t in m["licenseFiles"]]
        rows.append({"Name": m["name"], "Version": m["revision"], "License": m["license"],
                     "LicenseText": ("\n\n" + "-" * 80 + "\n\n").join(texts)})
    Path(out).write_text(json.dumps(rows, indent=1) + "\n", encoding="utf-8")


# ---------- bundled memory plugins (core pack) ----------
def _defines_memory_provider(tree: ast.AST) -> bool:
    """A top-level class deriving from ``MemoryProvider`` (bare name or ``x.MemoryProvider``)."""
    for node in getattr(tree, "body", []):
        if isinstance(node, ast.ClassDef):
            for b in node.bases:
                if (isinstance(b, ast.Name) and b.id == "MemoryProvider") or (
                        isinstance(b, ast.Attribute) and b.attr == "MemoryProvider"):
                    return True
    return False


def selftest_memory_plugin(plugin_dir: str) -> None:
    """What the engine's discovery needs of a bundled provider (plugins/memory/__init__.py at the pin: a dir with
    ``__init__.py``, loaded through ``register(ctx)`` or a ``MemoryProvider`` subclass), checked by parsing only:
    this script never imports plugin or engine code. Then the FTS5 check nisso_memory's is_available() makes,
    on the interpreter running this (the pack's own CPython)."""
    d = Path(plugin_dir)
    init = d / "__init__.py"
    if not init.is_file():
        raise SystemExit(f"{d}: no __init__.py, the engine would not discover it")
    trees = {}
    for f in sorted(d.glob("*.py")):
        try:
            trees[f.name] = ast.parse(f.read_text(encoding="utf-8"), filename=str(f))
        except SyntaxError as e:
            raise SystemExit(f"{f}: {e}") from e
    has_register = any(isinstance(n, ast.FunctionDef) and n.name == "register" for n in trees["__init__.py"].body)
    if not has_register and not _defines_memory_provider(trees["__init__.py"]):
        raise SystemExit(f"{init}: neither register(ctx) nor a MemoryProvider subclass")
    if not any(_defines_memory_provider(t) for t in trees.values()):
        raise SystemExit(f"{d}: no module defines a MemoryProvider subclass")
    con = sqlite3.connect(":memory:")
    try:
        con.execute("CREATE VIRTUAL TABLE t USING fts5(x, tokenize = 'unicode61 remove_diacritics 2')")
    except sqlite3.OperationalError as e:
        raise SystemExit(f"this Python's sqlite3 has no FTS5: {e}") from e
    finally:
        con.close()
    print(f"memory plugin ok: {d.name}")


def selftest_backend_plugin(plugin_dir: str) -> None:
    """What the engine needs to load a bundled plugin without an entry in the config: ``kind: backend``, its folder's
    name, and ``register(ctx)``. Checked by parsing only."""
    d = Path(plugin_dir)
    manifest = dict(re.findall(r"^(\w+):\s*(.+?)\s*$", (d / "plugin.yaml").read_text(encoding="utf-8"), re.M))
    if manifest.get("kind") != "backend":
        raise SystemExit(f"{d}: kind is {manifest.get('kind')!r}, only a backend loads by itself")
    if manifest.get("name") != d.name:
        raise SystemExit(f"{d}: the name in plugin.yaml is {manifest.get('name')!r}")
    trees = {}
    for f in sorted(d.glob("*.py")):
        try:
            trees[f.name] = ast.parse(f.read_text(encoding="utf-8"), filename=str(f))
        except SyntaxError as e:
            raise SystemExit(f"{f}: {e}") from e
    if not any(isinstance(n, ast.FunctionDef) and n.name == "register" for n in trees["__init__.py"].body):
        raise SystemExit(f"{d}: __init__.py has no register(ctx)")
    print(f"backend plugin ok: {d.name}")


# ---------- the engine-side Hindsight provider (vendored, catalog-pinned) ----------
def _sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def hindsight_plugin_files(lock_file: str) -> None:
    """``<url> <sha256> <name>`` per vendored file (raw.githubusercontent at the pinned commit), LICENSE last."""
    lock = json.loads(Path(lock_file).read_text(encoding="utf-8"))
    base = f"https://raw.githubusercontent.com/{lock['repo']}/{lock['commit']}"
    for name, sha in lock["files"].items():
        if "/" in name or name.startswith("."):
            raise SystemExit(f"bad vendored file name: {name}")
        print(f"{base}/{lock['subdir']}/{name} {sha} {name}")
    print(f"{base}/{lock['license']['path']} {lock['license']['sha256']} LICENSE")


# Each patch: (file, old, new). Applied exactly once, or the build stops (the pinned text moved).
HINDSIGHT_PATCHES = (
    # No fallback to the process user's ~/.hindsight/config.json: the built-in engine writes
    # $HERMES_HOME/hindsight/config.json for every profile, and must never read the user's Hindsight setup.
    ("__init__.py",
     '        paths.append(Path.home() / ".hindsight" / "config.json")\n',
     "        pass  # nisso: no ~/.hindsight fallback in the built-in engine (vendored patch)\n"),
    # Backups never include the process user's ~/.hindsight.
    ("__init__.py",
     '            return [str(Path.home() / ".hindsight")]\n',
     "            return []  # nisso: ~/.hindsight is the user's, never the built-in engine's (vendored patch)\n"),
    # A shared bot: the bank, tags and rights its share's rules give it, and no other (nisso_memory/hindsight_share.py).
    ("__init__.py",
     "from .embedded import (\n",
     "try:  # nisso: a shared bot's memory (vendored patch)\n"
     "    from plugins.memory.nisso_memory import hindsight_share as _nisso_share\n"
     "except Exception:  # pragma: no cover - the core pack bundles both\n"
     "    _nisso_share = None\n"
     "_NISSO_SHARE_HOME = re.compile(r\"share-[0-9a-f]{16}\")\n\n"
     "from .embedded import (\n"),
    ("__init__.py",
     "        self._apply_connection_settings(cfg)\n"
     "        self._apply_retain_settings(cfg)\n"
     "        self._apply_recall_settings(cfg)\n",
     "        self._apply_connection_settings(cfg)\n"
     "        self._apply_retain_settings(cfg)\n"
     "        self._apply_recall_settings(cfg)\n"
     "        # nisso: a shared bot gets its share's bank or none (vendored patch)\n"
     "        _home = get_hermes_home()\n"
     "        if not (_nisso_share.enforce(self, _home) if _nisso_share else not _NISSO_SHARE_HOME.fullmatch(_home.name)):\n"
     "            self._mode = \"disabled\"\n"
     "            return\n"),
    ("__init__.py",
     "        write(bank_ids[0])\n",
     "        if _nisso_share and not _nisso_share.may_write(self, bank_ids):  # nisso (vendored patch)\n"
     "            return\n"
     "        write(bank_ids[0])\n"),
    ("__init__.py",
     "    def _enqueue_retain(self, retain: _PendingRetain) -> None:\n",
     "    def _enqueue_retain(self, retain: _PendingRetain) -> None:\n"
     "        if _nisso_share and not _nisso_share.may_write(self, retain.bank_ids):  # nisso (vendored patch)\n"
     "            return\n"),
    ("__init__.py",
     "        Single-bank configs query exactly ``_bank_id``.\n        \"\"\"\n",
     "        Single-bank configs query exactly ``_bank_id``.\n        \"\"\"\n"
     "        if _nisso_share and not _nisso_share.may_read(self):  # nisso (vendored patch)\n"
     "            return []\n"),
    ("__init__.py",
     "            resp = self._retain_batch(item, bank_id=bank_id, retain_async=self._retain_async)\n",
     "            resp = self._retain_batch(  # nisso: a share's tool retain is a document (vendored patch)\n"
     "                item, bank_id=bank_id, retain_async=self._retain_async,\n"
     "                document_id=_nisso_share.tool_document(self) if _nisso_share else None,\n"
     "            )\n"),
    ("__init__.py",
     "            return tool_error(f\"Unknown tool: {tool_name}\")\n",
     "            return tool_error(f\"Unknown tool: {tool_name}\")\n"
     "        if _nisso_share and not _nisso_share.may_call(self, tool_name):  # nisso (vendored patch)\n"
     "            return tool_error(\"This memory is not available to this bot.\")\n"),
    ("__init__.py",
     "        self._session_id, self._document_id = new_id, _mint_document_id(new_id)\n",
     "        if _nisso_share:  # nisso: the guest's own tools stay marked in a compression or a branch (vendored patch)\n"
     "            _nisso_share.session_switched(self, new_id, str(parent_session_id or \"\"), reset)\n"
     "        self._session_id, self._document_id = new_id, _mint_document_id(new_id)\n"),
    ("__init__.py",
     "        if not require_checkpoint:\n",
     "        if _nisso_share:  # nisso (vendored patch)\n"
     "            _nisso_share.before_compress(self)\n"
     "        if not require_checkpoint:\n"),
    ("__init__.py",
     "    def _reflect(self, query: str) -> str | None:\n",
     "    def _reflect(self, query: str) -> str | None:\n"
     "        if _nisso_share and not _nisso_share.may_read(self):  # nisso (vendored patch)\n"
     "            return None\n"),
    ("__init__.py",
     "        block = f\"# Hindsight Memory\\nActive{label}. Bank: {self._bank_id}, budget: {self._budget}.\\n{tail}\"\n",
     "        block = f\"# Hindsight Memory\\nActive{label}. Bank: {self._bank_id}, budget: {self._budget}.\\n{tail}\"\n"
     "        if _nisso_share:  # nisso: who the guest is, in a shared bot (vendored patch)\n"
     "            block = _nisso_share.prompt(self, block)\n"),
)


def patch_hindsight_plugin(plugin_dir: str) -> None:
    """The two vendored patches above; a NOTICE file names them (MIT keeps the licence text alongside)."""
    d = Path(plugin_dir)
    for name, old, new in HINDSIGHT_PATCHES:
        f = d / name
        text = f.read_text(encoding="utf-8")
        if text.count(old) != 1:
            raise SystemExit(f"{f}: patch anchor found {text.count(old)} times, expected 1")
        f.write_text(text.replace(old, new), encoding="utf-8")
    (d / "NOTICE-NISSO").write_text(
        "Vendored from vectorize-io/hindsight (hindsight-integrations/hermes), MIT, Copyright (c) 2025 Vectorize AI, Inc.\n"
        "Modified for the built-in engine: _load_config() does not fall back to ~/.hindsight/config.json,\n"
        "backup_paths() returns no path under the user's home, and a shared bot uses only the bank its share's rules\n"
        "give it (nisso_memory/hindsight_share.py).\n", encoding="utf-8")
    print(f"hindsight plugin patched: {len(HINDSIGHT_PATCHES)} changes")


# ---------- the Hindsight server (hindsight-api in the memory pack) ----------
# Each patch: (file in hindsight_api, old, new, how many times old is there). Any other number stops the build.
HINDSIGHT_SERVER_PATCHES = (
    # What is said now before what was imported: an import queues thousands of texts, in batches; a turn or a tool call
    # of a bot is one item. In the order of arrival alone, a bot would learn nothing new until the whole import is done.
    ("engine/db/ops_postgresql.py",
     "                    ORDER BY o.created_at\n",
     "                    ORDER BY (COALESCE((o.result_metadata->>'items_count')::int, 1) > 1), o.created_at\n",
     3),
    # Work cut off by a crash is taken back whatever name this computer had then: the worker's name is the host name,
    # which changes with the network. Only the built-in engine's one server uses this database, so no one else is at it.
    ("worker/poller.py",
     "                # First, recover batch API operations (before resetting worker tasks)\n",
     "                async with self._backend.acquire() as conn:  # nisso: the only worker here (patch)\n"
     "                    await conn.execute(\n"
     "                        f\"UPDATE {fq_table('async_operations', schema)} SET worker_id = $1 \"\n"
     "                        \"WHERE status = 'processing' AND worker_id IS DISTINCT FROM $1\",\n"
     "                        self._worker_id,\n"
     "                    )\n"
     "                # First, recover batch API operations (before resetting worker tasks)\n",
     1),
)


def patch_hindsight_server(package_dir: str) -> None:
    """Patches the installed hindsight_api and compiles the changed files again (the pack ships bytecode)."""
    import py_compile

    d = Path(package_dir)
    for name, old, new, times in HINDSIGHT_SERVER_PATCHES:
        f = d / name
        text = f.read_text(encoding="utf-8")
        if text.count(old) != times:
            raise SystemExit(f"{f}: patch anchor found {text.count(old)} times, expected {times}")
        f.write_text(text.replace(old, new), encoding="utf-8")
        py_compile.compile(str(f), doraise=True)
    (d / "NOTICE-NISSO").write_text(
        "hindsight-api (vectorize-io/hindsight), MIT, Copyright (c) 2025 Vectorize AI, Inc.\n"
        "Modified for the built-in engine: single new memories go before queued batches, and a start takes back\n"
        "the work that an earlier run left unfinished under another host name.\n", encoding="utf-8")
    print(f"hindsight server patched: {len(HINDSIGHT_SERVER_PATCHES)} changes")


# ---------- node, npm and uv shipped in the core (build-pack.sh, bundle_tools) ----------
# A connection (MCP server) started by a bare `node`, `npx` or `uvx` runs on the engine's own copy of that tool, which
# upstream installs on first use through its package manager. The pack ships no package manager runtime on purpose: with
# it, the engine also builds itself a second Python environment without most of its packages and runs from that one at
# the next start. So the tools are in the pack, recorded the way the engine records an installed one.
LAUNCHER_ANCHOR = "    pm.ensure(package)\n    if package == \"uv\":\n"
LAUNCHER_PATCH = (
    "    # Nisso: the pack ships these tools; the package manager is asked only for one that is missing.\n"
    "    if (pm.uv_launcher(command) if package == \"uv\" else pm.installed_package(package)) is None:\n"
    "        pm.ensure(package)\n"
    "    if package == \"uv\":\n")


def patch_mcp_launcher(repo: str) -> None:
    f = Path(repo) / "tools" / "mcp" / "config.py"
    text = f.read_text(encoding="utf-8")
    if text.count(LAUNCHER_ANCHOR) != 1:
        raise SystemExit(f"{f}: patch anchor found {text.count(LAUNCHER_ANCHOR)} times, expected 1")
    f.write_text(text.replace(LAUNCHER_ANCHOR, LAUNCHER_PATCH), encoding="utf-8")


def tool_version(lock_file: str, name: str) -> None:
    print(json.loads(Path(lock_file).read_text(encoding="utf-8"))["packages"][name]["version"])


def tool_facts(store: str, lock_file: str, platform: str) -> None:
    """The store's facts.json for the tools in it, pinned by the engine's own pm/lock.json. `digest` is the archive's
    sha256: the engine compares it only when its package manager repairs an entry, which never happens in a pack."""
    lock = json.loads(Path(lock_file).read_text(encoding="utf-8"))["packages"]
    packages = {}
    for name in ("node", "npm", "uv"):
        version, arts = lock[name]["version"], lock[name]["artifacts"]
        sha = (arts.get(platform) or arts["any"])["sha256"]
        entry = f"{name}-{version}-{platform}"
        if not (Path(store) / entry).is_dir():
            raise SystemExit(f"{entry} is not in the tool store")
        packages[name] = {"artifacts": [sha], "digest": sha, "entry": entry,
                          "env": {} if name == "uv" else {"PATH": ["{{store}}/" + entry + "/bin"]},
                          "owners": [], "target": platform, "version": version}
    (Path(store) / "facts.json").write_text(json.dumps({"packages": packages, "schema": 1}, indent=2) + "\n", encoding="utf-8")


def tool_licenses(out: str, store: str) -> None:
    """Adds node, uv, npm and every package npm bundles to the runtime licence rows in `out`."""
    rows = json.loads(Path(out).read_text(encoding="utf-8"))
    facts = json.loads((Path(store) / "facts.json").read_text(encoding="utf-8"))["packages"]
    entry = {n: Path(store) / f["entry"] for n, f in facts.items()}
    rows.append({"Name": "Node.js", "Version": facts["node"]["version"], "License": "MIT",
                 "LicenseText": (entry["node"] / "LICENSE").read_text(encoding="utf-8")})
    rows.append({"Name": "uv", "Version": facts["uv"]["version"], "License": "MIT OR Apache-2.0",
                 "LicenseText": (entry["uv"] / "LICENSE-MIT").read_text(encoding="utf-8")})
    npm, seen = entry["npm"] / "lib" / "node_modules" / "npm", set()
    for f in sorted(npm.rglob("package.json")):
        parents = f.parent.parent.name, f.parent.parent.parent.name
        if f.parent != npm and parents[0] != "node_modules" and not (parents[0].startswith("@") and parents[1] == "node_modules"):
            continue  # a package.json inside a package (e.g. dist/commonjs), not a package
        d = json.loads(f.read_text(encoding="utf-8"))
        key = (d.get("name"), d.get("version"))
        if not all(key) or key in seen:
            continue
        seen.add(key)
        lic = d.get("license")
        if lic is None and isinstance(d.get("licenses"), list):  # the old form: [{"type": "Apache 2.0"}]
            lic = " OR ".join(str(x.get("type")) for x in d["licenses"] if isinstance(x, dict) and x.get("type")) or None
        texts = [p.read_text(encoding="utf-8", errors="replace") for p in sorted(f.parent.iterdir())
                 if p.is_file() and re.match(r"(licen[cs]e|copying|notice)", p.name, re.I)]
        rows.append({"Name": key[0] if f.parent == npm else f"{key[0]} (in npm)", "Version": key[1],
                     "License": lic if isinstance(lic, str) else "UNKNOWN",
                     "LicenseText": ("\n\n" + "-" * 80 + "\n\n").join(texts) if texts else None})
    Path(out).write_text(json.dumps(rows, indent=1) + "\n", encoding="utf-8")


if __name__ == "__main__":
    cmd, *args = sys.argv[1:]
    {"dist-info": dist_info, "stamp": stamp, "manifest": manifest, "launcher": launcher,
     "licenses": licenses, "models-plan": models_plan, "models-meta": models_meta,
     "selftest-memory-plugin": selftest_memory_plugin, "selftest-backend-plugin": selftest_backend_plugin,
     "hindsight-plugin-files": hindsight_plugin_files,
     "patch-hindsight-plugin": patch_hindsight_plugin, "patch-hindsight-server": patch_hindsight_server, "patch-mcp-launcher": patch_mcp_launcher,
     "tool-version": tool_version, "tool-facts": tool_facts, "tool-licenses": tool_licenses}[cmd](*args)
