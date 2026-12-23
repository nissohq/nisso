#!/bin/bash
# Build a Nisso engine pack (darwin-arm64, or linux-x64 / linux-arm64 for the VPS server pack) from the pinned
# versions in app/engine.lock.json. The platform is the build machine's own; Linux packs are built inside a container
# by scripts/engine/build-pack-linux.sh (core and memory-local only: the VPS's Hindsight pack is not built yet).
#
#   scripts/engine/build-pack.sh core   --work <dir> --out <dir> [--engine-src <git clone>] [--gateway-isolated]
#   scripts/engine/build-pack.sh memory --work <dir> --out <dir>
#   scripts/engine/build-pack.sh memory-local --work <dir> --out <dir>   (after core in the same --work, or CORE_PAYLOAD=<core>/hermes)
#
# core   = Hermes Agent at the pinned commit, with nisso_memory bundled as a memory provider and nisso_projects (macOS: also nisso_jail) as plugins: CPython (the version the engine's own pm/lock.json pins) + the locked
#          dependency venv (uv sync --frozen --all-extras minus [tool.hermes] opt-in extras), laid out like
#          upstream's sealed payload (scripts/build/agent.py: manifest.json, bin/ launchers, hermes-agent.pth,
#          install-stamp.json with updateMechanism "external"), plus node, npm and uv for the connections (MCP
#          servers) that need them. No ffmpeg, no frontends.
# memory = Hindsight (hindsight-api-slim + the extras in HINDSIGHT_EXTRAS) installed with --require-hashes from
#          scripts/engine/hindsight-requirements.txt into its own CPython 3.12, plus the models it would download on
#          first use (scripts/engine/hindsight-models.json, pinned by revision + sha256) under hindsight/models/.
# memory-local = nisso_memory's local embedder: onnxruntime + tokenizers (memory-local-requirements.txt, --no-deps) in
#          local/site for the core's CPython, and e5-small int8 + tokenizer (memory-local-models.json) in local/model.
#          Over MEMORY_LOCAL_BUDGET_KB unpacked fails the build (verify-pack.mjs --budget).
#
# Output: <out>/engine-<platform>-<kind>.tar.xz (+ .sha256, and .sig when ENGINE_SIGNING_KEY names an ed25519
# PEM private key). xz, not zstd: macOS /usr/bin/tar (bsdtar 3.5.3) has no built-in zstd and shells out to a
# `zstd` binary that a stranger's Mac does not have; its xz support is built in (liblzma).
#
# Safety: this script runs engine code twice, in the core's steps 5b and 6b (memory_plugin_smoke.py, mcp_tools_smoke.py: an
# empty environment, a throwaway HOME and HERMES_HOME, a dead proxy); otherwise it never runs the engine or Hindsight code. Only uv, the downloaded CPython (in -I mode, on
# scripts/engine/pack_helpers.py, and for the memory pack on models_selfcheck.py, which loads the bundled models with
# huggingface_hub/transformers/onnxruntime/flashrank/tiktoken offline, never importing hindsight_api) and tar run. HOME, XDG and UV caches point into --work.
set -euo pipefail

KIND="${1:-}"; shift || true
WORK=""; OUT=""; ENGINE_SRC=""; GATEWAY_ISOLATED=false
while [ $# -gt 0 ]; do
  case "$1" in
    --work) WORK="$2"; shift 2 ;;
    --out) OUT="$2"; shift 2 ;;
    --engine-src) ENGINE_SRC="$2"; shift 2 ;;
    --gateway-isolated) GATEWAY_ISOLATED=true; shift ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done
case "$KIND" in core|memory|memory-local) ;; *) echo "usage: $0 core|memory|memory-local --work <dir> --out <dir> [--engine-src <dir>] [--gateway-isolated]" >&2; exit 2 ;; esac
[ -n "$WORK" ] && [ -n "$OUT" ] || { echo "--work and --out are required" >&2; exit 2; }
case "$(uname -s)-$(uname -m)" in
  Darwin-arm64) PLATFORM=darwin-arm64 ;;
  Linux-x86_64) PLATFORM=linux-x64 ;;
  Linux-aarch64) PLATFORM=linux-arm64 ;;
  *) echo "unsupported build platform: $(uname -s)-$(uname -m)" >&2; exit 2 ;;
esac
export NISSO_PACK_PLATFORM="$PLATFORM"
# The few tools that differ between macOS and a Linux build container.
if [ "$PLATFORM" = darwin-arm64 ]; then
  SYS_PY=/usr/bin/python3
  sha256_of() { shasum -a 256 "$1" | awk '{print $1}'; }
  file_size() { /usr/bin/stat -f %z "$1"; }
  # Name, size and mode of everything under the current dir.
  tree_listing() { /usr/bin/find . -print0 | sort -z | xargs -0 /usr/bin/stat -f '%N %z %p'; }
  SHA256_STREAM="shasum -a 256"
else
  SYS_PY="$(command -v python3)"
  sha256_of() { sha256sum "$1" | awk '{print $1}'; }
  file_size() { stat -c %s "$1"; }
  tree_listing() { find . -print0 | sort -z | xargs -0 stat -c '%n %s %a'; }
  SHA256_STREAM=sha256sum
fi

HERE="$(cd "$(dirname "$0")" && pwd)"
APP="$(cd "$HERE/../.." && pwd)"
LOCK="$APP/engine.lock.json"
mkdir -p "$WORK" "$OUT"
WORK="$(cd "$WORK" && pwd)"; OUT="$(cd "$OUT" && pwd)"
DL="$WORK/downloads"; mkdir -p "$DL"

# Keep every cache and the build's HOME inside the work dir.
export HOME="$WORK/home" XDG_CACHE_HOME="$WORK/home/.cache" XDG_CONFIG_HOME="$WORK/home/.config"
export UV_CACHE_DIR="$WORK/uv-cache" UV_PYTHON_DOWNLOADS=never UV_NO_CONFIG=1 PIP_CONFIG_FILE=/dev/null
unset HERMES_HOME PYTHONPATH PYTHONHOME VIRTUAL_ENV
mkdir -p "$HOME"

lock_get() { /usr/bin/plutil -extract "$1" raw -o - "$LOCK" 2>/dev/null || node -e "const l=require(process.argv[1]);console.log(process.argv[2].split('.').reduce((o,k)=>o[k],l))" "$LOCK" "$1"; }

# fetch <url> <sha256> <dest>: download once, verify the digest every time.
fetch() {
  local url="$1" sha="$2" dest="$3"
  if [ ! -f "$dest" ]; then
    curl -fL --retry 8 --retry-all-errors --retry-delay 5 -o "$dest.part" "$url"
    mv "$dest.part" "$dest"
  fi
  [ "$(sha256_of "$dest")" = "$sha" ] || { echo "sha256 mismatch: $dest" >&2; rm -f "$dest"; exit 1; }
}

# pm_artifact <src> <name>: "<url> <sha256>" of a tool for this platform that engine's own pm/lock.json pins.
pm_artifact() {
  git -C "$1" show "$ENGINE_COMMIT:pm/lock.json" | "$SYS_PY" -I -c '
import json,sys; t=json.load(sys.stdin)["packages"][sys.argv[1]]["artifacts"]; a=t.get(sys.argv[2]) or t["any"]; print(a["url"], a["sha256"])' "$2" "$PLATFORM"
}

dir_size() { du -sk "$1" | awk '{printf "%.1f MB", $1/1024}'; }

ENGINE_TAG="$(lock_get hermes.tag)"
ENGINE_COMMIT="$(lock_get hermes.commit)"
HINDSIGHT_VERSION="$(lock_get hindsight.version)"
ENGINE_VERSION="${ENGINE_TAG#v}"
PACK_REV="${PACK_REV:-1}"
PACK_ID="e-${ENGINE_VERSION}-${HINDSIGHT_VERSION}-${KIND}-${PACK_REV}"
STAGE="$WORK/stage-$KIND"
rm -rf "$STAGE"; mkdir -p "$STAGE"

# The messaging channels' extras (messaging slack matrix matrix-e2ee telegram discord google-chat sms teams feishu) are
# left out on every platform: Nisso ships no messaging channels (patch-no-channels below removes their adapters).
# termux and termux-all too: Android install bundles whose only package outside [all] is python-telegram-bot.
CORE_EXCLUDED_EXTRAS="${CORE_EXCLUDED_EXTRAS:-piper silk voice stt-whisper messaging slack matrix matrix-e2ee telegram discord google-chat sms teams feishu termux termux-all}"
# Packages never installed, whatever pulls them (owner decision, fix wave I4):
#   av           - PyAV's wheel bundles GPL libx264/libx265 (voice/stt-whisper extras, via faster-whisper too);
#   pillow-heif  - a core dependency whose wheel bundles GPL libx265 (HEIC encode). The engine imports it by that name
#                  only and treats it as optional (tools/vision_tools_image_prep.py:204-214, agent/image_routing.py:
#                  480-484), so the GPL-free pi-heif (module pi_heif) cannot stand in: HEIC/HEIF input is not
#                  supported by the built-in engine (Pillow >= 11.3 still decodes AVIF natively).
CORE_EXCLUDED_PACKAGES="${CORE_EXCLUDED_PACKAGES:-av pillow-heif}"

# nisso_memory (app/engine/plugins/nisso_memory) as a BUNDLED engine memory provider: one copy for every profile,
# discovered by name (bundled wins), loaded in-process. Without eval/ (the calibration data and runner) and tests.
# It also carries the built-in Hindsight's LLM bridge (llm_bridge.py, `__main__.py bridge`): pack.json declares it as
# plugins.llmBridge, and the smoke (5b) serves one request through it on loopback with a fake backend.
# Refuses an engine that already ships a provider of that name (spec R4). Bytecode comes from step 5.
NISSO_MEMORY_REL="hermes-agent/plugins/memory/nisso_memory"
bundle_nisso_memory() {
  local repo="$1" py="$2" dest="$1/plugins/memory/nisso_memory"
  [ -d "$repo/plugins/memory" ] || { echo "the engine has no plugins/memory dir" >&2; exit 1; }
  [ ! -e "$dest" ] || { echo "the engine already bundles a memory provider named nisso_memory (R4)" >&2; exit 1; }
  mkdir -p "$dest"
  (cd "$APP/engine/plugins/nisso_memory" && COPYFILE_DISABLE=1 tar -cf - --exclude ./eval --exclude ./tests \
      --exclude __pycache__ --exclude '*.pyc' .) | tar -xf - -C "$dest"
  "$py" -I "$HERE/pack_helpers.py" selftest-memory-plugin "$dest"
  echo "nisso_memory: $(dir_size "$dest")"
}

# nisso_jail (app/engine/plugins/nisso_jail): the Seatbelt jail of a shared bot, a general engine plugin at
# plugins/nisso_jail. Refuses an engine that already ships one of that name. Then runs its self-test with the pack's own
# Python: a build whose jail does not hold on this Mac (a macOS or sandbox change) must not ship. Needs a Mac that can
# sandbox. A Linux pack (the VPS) has no Seatbelt: it ships without the jail and its pack.json declares none, so the
# app never offers sharing on it (fail closed: src/main/sharing/engine-ops.ts needs plugins.nissoJail).
NISSO_JAIL_REL="hermes-agent/plugins/nisso_jail"
bundle_nisso_jail() {
  local repo="$1" py="$2" dest="$1/plugins/nisso_jail" result
  if [ "$PLATFORM" != darwin-arm64 ]; then echo "nisso_jail: not on $PLATFORM (Seatbelt is macOS only)"; return 0; fi
  [ -d "$repo/plugins" ] || { echo "the engine has no plugins dir" >&2; exit 1; }
  [ ! -e "$dest" ] || { echo "the engine already bundles a plugin named nisso_jail" >&2; exit 1; }
  mkdir -p "$dest"
  (cd "$APP/engine/plugins/nisso_jail" && COPYFILE_DISABLE=1 tar -cf - --exclude __pycache__ --exclude '*.pyc' .) \
    | tar -xf - -C "$dest"
  result="$("$py" -I -B "$dest/selftest.py")" || { echo "nisso_jail self-test failed: $result" >&2; exit 1; }
  echo "nisso_jail: $(dir_size "$dest") $result"
}

# nisso_projects (app/engine/plugins/nisso_projects): tells each session which of the owner's projects it belongs to. A
# general engine plugin of kind backend at plugins/nisso_projects, on every platform. Refuses an engine that already ships
# one of that name. Then its self-test runs with the pack's own Python.
NISSO_PROJECTS_REL="hermes-agent/plugins/nisso_projects"
bundle_nisso_projects() {
  local repo="$1" py="$2" dest="$1/plugins/nisso_projects" result
  [ -d "$repo/plugins" ] || { echo "the engine has no plugins dir" >&2; exit 1; }
  [ ! -e "$dest" ] || { echo "the engine already bundles a plugin named nisso_projects" >&2; exit 1; }
  mkdir -p "$dest"
  (cd "$APP/engine/plugins/nisso_projects" && COPYFILE_DISABLE=1 tar -cf - --exclude __pycache__ --exclude '*.pyc' .) \
    | tar -xf - -C "$dest"
  "$py" -I "$HERE/pack_helpers.py" selftest-backend-plugin "$dest"
  result="$("$py" -I -B "$dest/selftest.py")" || { echo "nisso_projects self-test failed: $result" >&2; exit 1; }
  echo "nisso_projects: $(dir_size "$dest") $result"
}

# nisso_fetch (app/engine/plugins/nisso_fetch): the Nisso page reader, web_extract without a key. A bundled web provider
# at plugins/web/nisso_fetch, on every platform; the engine finds it there by itself (key web/nisso_fetch).
# patch-web-extract below makes web_extract use it when nothing keyed or chosen can extract. Refuses an engine that
# already ships one of that name. Its self-test needs the venv's httpx and lxml, so it runs after step 3.
NISSO_FETCH_REL="hermes-agent/plugins/web/nisso_fetch"
bundle_nisso_fetch() {
  local repo="$1" dest="$1/plugins/web/nisso_fetch"
  [ -d "$repo/plugins/web" ] || { echo "the engine has no plugins/web dir" >&2; exit 1; }
  [ ! -e "$dest" ] || { echo "the engine already bundles a web provider named nisso_fetch" >&2; exit 1; }
  mkdir -p "$dest"
  (cd "$APP/engine/plugins/nisso_fetch" && COPYFILE_DISABLE=1 tar -cf - --exclude __pycache__ --exclude '*.pyc' .) \
    | tar -xf - -C "$dest"
}
selftest_nisso_fetch() {
  local repo="$1" py="$2" dest="$1/plugins/web/nisso_fetch" result
  result="$("$py" -I -B "$dest/selftest.py")" || { echo "nisso_fetch self-test failed: $result" >&2; exit 1; }
  echo "nisso_fetch: $(dir_size "$dest") $result"
}

# The engine-side Hindsight provider (spec R3), vendored at the catalog-pinned commit (hindsight-plugin.lock.json: every
# file sha256-checked, MIT) as a BUNDLED provider beside nisso_memory: it must live in the core pack, because the pack
# launcher resets PYTHONPATH, so nothing outside the core venv and repo can reach the engine. Patched so it never reads or
# backs up the user's ~/.hindsight (pack_helpers.py patch-hindsight-plugin). Its client is installed into the venv in
# step 3b. The app selects it (memory.provider: hindsight) only in Hindsight mode with the memory pack active.
HINDSIGHT_PLUGIN_REL="hermes-agent/plugins/memory/hindsight"
bundle_hindsight_plugin() {
  local repo="$1" py="$2" dest="$1/plugins/memory/hindsight"
  [ ! -e "$dest" ] || { echo "the engine already bundles a memory provider named hindsight" >&2; exit 1; }
  local cache="$DL/hindsight-plugin"; mkdir -p "$cache" "$dest"
  local url sha name
  while read -r url sha name; do
    fetch "$url" "$sha" "$cache/$name"
    cp "$cache/$name" "$dest/$name"
  done < <("$py" -I "$HERE/pack_helpers.py" hindsight-plugin-files "$HERE/hindsight-plugin.lock.json")
  "$py" -I "$HERE/pack_helpers.py" patch-hindsight-plugin "$dest"
  "$py" -I "$HERE/pack_helpers.py" selftest-memory-plugin "$dest"
  echo "hindsight plugin: $(dir_size "$dest")"
}

# node, npm and uv at the versions the engine itself pins, in the pack's tool store (pack_helpers.py says why they are
# shipped). Only what runs: no headers, no docs, and not node's own npm (the store's npm is the pinned one).
UV_LICENSE_SHA256=860e3d7a86b84e6a7012c7a635fc64df475cebc6cce34dfeb73a5982ec58176c
bundle_tools() {
  local src="$1" repo="$2" py="$3" store="$4" name url sha v dest
  for name in node npm uv; do
    read -r url sha <<<"$(pm_artifact "$src" "$name")"
    fetch "$url" "$sha" "$DL/$(basename "$url")"
    v="$("$py" -I "$HERE/pack_helpers.py" tool-version "$repo/pm/lock.json" "$name")"
    dest="$store/$name-$v-$PLATFORM"; mkdir -p "$dest"
    case "$name" in
      node)
        local top; top="$(basename "$url" .tar.xz)"
        tar -xJf "$DL/$(basename "$url")" -C "$dest" --strip-components 1 "$top/bin/node" "$top/LICENSE" ;;
      npm)
        mkdir -p "$dest/lib/node_modules/npm" "$dest/bin"
        tar -xzf "$DL/$(basename "$url")" -C "$dest/lib/node_modules/npm" --strip-components 1 \
          --exclude 'package/docs' --exclude 'package/man'
        ln -s ../lib/node_modules/npm/bin/npm-cli.js "$dest/bin/npm"
        ln -s ../lib/node_modules/npm/bin/npx-cli.js "$dest/bin/npx"
        chmod +x "$dest/lib/node_modules/npm/bin/npm-cli.js" "$dest/lib/node_modules/npm/bin/npx-cli.js" ;;
      uv)
        tar -xzf "$DL/$(basename "$url")" -C "$dest" --strip-components 1
        fetch "https://raw.githubusercontent.com/astral-sh/uv/$v/LICENSE-MIT" "$UV_LICENSE_SHA256" "$DL/uv-$v-LICENSE-MIT"
        cp "$DL/uv-$v-LICENSE-MIT" "$dest/LICENSE-MIT" ;;
    esac
  done
  "$py" -I "$HERE/pack_helpers.py" tool-facts "$store" "$repo/pm/lock.json" "$PLATFORM"
  "$py" -I "$HERE/pack_helpers.py" patch-mcp-launcher "$repo"
  echo "tools: $(dir_size "$store")"
}

build_core() {
  local src="${ENGINE_SRC:-$WORK/engine-src}"
  if [ ! -d "$src/.git" ]; then
    git clone --filter=blob:none https://github.com/NousResearch/hermes-agent.git "$src"
  fi
  git -C "$src" cat-file -e "$ENGINE_COMMIT^{commit}" || git -C "$src" fetch origin --tags
  [ "$(git -C "$src" rev-parse "$ENGINE_TAG^{commit}")" = "$(git -C "$src" rev-parse "$ENGINE_COMMIT^{commit}")" ] \
    || { echo "tag $ENGINE_TAG does not point at $ENGINE_COMMIT" >&2; exit 1; }
  local full_commit epoch; full_commit="$(git -C "$src" rev-parse "$ENGINE_COMMIT^{commit}")"
  epoch="$(git -C "$src" log -1 --format=%ct "$full_commit")"

  # 1. Toolchain pinned by the engine itself (pm/lock.json at the pinned commit).
  read -r py_url py_sha <<<"$(pm_artifact "$src" python)"
  read -r uv_url uv_sha <<<"$(pm_artifact "$src" uv)"
  fetch "$py_url" "$py_sha" "$DL/$(basename "$py_url")"
  fetch "$uv_url" "$uv_sha" "$DL/$(basename "$uv_url")"
  local uvdir="$WORK/uv"; rm -rf "$uvdir"; mkdir -p "$uvdir"
  tar -xzf "$DL/$(basename "$uv_url")" -C "$uvdir" --strip-components 1
  UV="$uvdir/uv"

  local payload="$STAGE/hermes"; mkdir -p "$payload/tools" "$payload/bin"
  tar -xzf "$DL/$(basename "$py_url")" -C "$payload"   # -> $payload/python
  local py="$payload/python/bin/python3"
  local minor; minor="$("$py" -I -c 'import sys;print(f"{sys.version_info[0]}.{sys.version_info[1]}")')"

  # 2. Source snapshot: upstream's INERT_SNAPSHOT_DIRS out (payload.py). Upstream adds scripts/whatsapp-bridge back;
  # Nisso does not (no messaging channels).
  local repo="$payload/hermes-agent"; mkdir -p "$repo"
  git -C "$src" -c core.autocrlf=false -c core.eol=lf archive --format=tar "$full_commit" -- \
    ':(exclude)tests' ':(exclude)tests-js' ':(exclude)website' ':(exclude)evals' ':(exclude).github' \
    ':(exclude)nix' ':(exclude)docker' ':(exclude)apps' ':(exclude)ui-tui' ':(exclude)web' \
    ':(exclude)scripts' ':(exclude)contributors' | tar -xf - -C "$repo"
  bundle_nisso_memory "$repo" "$py"
  bundle_nisso_jail "$repo" "$py"
  bundle_nisso_projects "$repo" "$py"
  bundle_nisso_fetch "$repo"
  "$py" -I "$HERE/pack_helpers.py" patch-board "$repo"
  "$py" -I "$HERE/pack_helpers.py" patch-no-channels "$repo"
  "$py" -I "$HERE/pack_helpers.py" patch-web-extract "$repo"
  bundle_hindsight_plugin "$repo" "$py"
  bundle_tools "$src" "$repo" "$py" "$payload/tools"

  # 3. Locked dependencies (no project install: the repo is bound through hermes-agent.pth, like upstream).
  local optin; optin="$("$py" -I -c 'import tomllib,sys;print(" ".join(f"--no-extra {e}" for e in tomllib.load(open(sys.argv[1],"rb"))["tool"]["hermes"].get("opt-in-extras",[])))' "$repo/pyproject.toml")"
  # Extras left out because they pull GPL code the licence gate refuses (spec §7): piper -> piper-tts
  # (GPL-3.0-or-later), silk -> pilk (GPLv3). Neither is in the engine's [all]; the engine can still add them on demand.
  # voice, stt-whisper -> av (above).
  local extra; for extra in $CORE_EXCLUDED_EXTRAS; do optin="$optin --no-extra $extra"; done
  local pkg; for pkg in $CORE_EXCLUDED_PACKAGES; do optin="$optin --no-install-package $pkg"; done
  "$UV" venv --relocatable --python "$py" "$payload/venv"
  # shellcheck disable=SC2086
  (cd "$repo" && UV_PROJECT_ENVIRONMENT="$payload/venv" "$UV" sync --frozen --all-packages --all-extras $optin \
      --no-install-project --no-install-package hermes-agent --no-dev --python "$py" --compile-bytecode)
  # uv links venv/bin/python* to the interpreter by absolute path; make them relative (upstream relativize_links).
  for l in "$payload"/venv/bin/*; do
    if [ -L "$l" ]; then
      case "$(readlink "$l")" in
        "$payload"/*) ln -sfn "$("$SYS_PY" -I -c 'import os,sys;print(os.path.relpath(sys.argv[1],sys.argv[2]))' "$(readlink "$l")" "$payload/venv/bin")" "$l" ;;
      esac
    fi
  done
  local site_rel="venv/lib/python$minor/site-packages"
  printf '%s\n' "../../../../hermes-agent" > "$payload/$site_rel/hermes-agent.pth"
  # 3b. The bundled Hindsight provider's client, hash-locked, without dependencies (they are the engine's own).
  "$UV" pip install --python "$payload/venv/bin/python3" --require-hashes --no-deps --compile-bytecode \
    -r "$HERE/hindsight-plugin-requirements.txt"
  # 3c. The page reader's self-test on the venv interpreter (httpx, lxml).
  selftest_nisso_fetch "$repo" "$payload/venv/bin/python3"

  # 4. Metadata, stamp, manifest, launchers (pack_helpers.py runs in -I mode and imports no engine code).
  "$py" -I "$HERE/pack_helpers.py" dist-info "$repo/pyproject.toml" "$repo"
  "$py" -I "$HERE/pack_helpers.py" stamp "$repo/install-stamp.json" "$full_commit" "$epoch" "$ENGINE_TAG"
  local entries; entries="$("$py" -I -c 'import tomllib,sys;print(" ".join(tomllib.load(open(sys.argv[1],"rb"))["project"]["scripts"]))' "$repo/pyproject.toml")"
  # shellcheck disable=SC2086
  "$py" -I "$HERE/pack_helpers.py" manifest "$payload/manifest.json" "$full_commit" "python/bin/python3" "$site_rel" $entries
  for name in $entries; do
    local entry; entry="$("$py" -I -c 'import tomllib,sys;print(tomllib.load(open(sys.argv[1],"rb"))["project"]["scripts"][sys.argv[2]])' "$repo/pyproject.toml" "$name")"
    "$py" -I "$HERE/pack_helpers.py" launcher "$payload/bin/$name" "$name" "$entry" "python/bin/python3" "hermes-agent" "$site_rel"
  done

  # 5. Bake bytecode for the source tree (compile only; nothing is imported or run).
  "$py" -I -m compileall -q -j0 --invalidation-mode unchecked-hash "$repo" >/dev/null || true

  # 5b. Real-engine smoke of the bundled memory provider (memory_plugin_smoke.py): the only step that runs engine code,
  # on the venv interpreter (-I; hermes-agent.pth binds the repo) with env -i, a throwaway HOME and HERMES_HOME under
  # the work dir and a dead proxy, so it reaches neither the network nor a real home; no bytecode is written.
  local sm="$WORK/memory-smoke"; rm -rf "$sm"; mkdir -p "$sm/home" "$sm/engine-home"
  (cd "$sm" && env -i HOME="$sm/home" HERMES_HOME="$sm/engine-home" PATH=/usr/bin:/bin TMPDIR="$sm" PYTHONDONTWRITEBYTECODE=1 \
    HTTPS_PROXY=http://127.0.0.1:9 https_proxy=http://127.0.0.1:9 HTTP_PROXY=http://127.0.0.1:9 http_proxy=http://127.0.0.1:9 \
    "$payload/venv/bin/python3" -I "$HERE/memory_plugin_smoke.py") || { echo "bundled memory plugin smoke failed" >&2; exit 1; }
  rm -rf "$sm"

  # 6. Licences: the venv's dists + the runtime (CPython, Hermes Agent).
  "$py" -I "$HERE/pack_helpers.py" licenses "$WORK/licenses-core.json" "$payload/$site_rel"
  "$py" -I -c '
import json,sys
rows=[{"Name":"Hermes Agent","Version":sys.argv[2],"License":"MIT","LicenseText":open(sys.argv[3]).read()},
      {"Name":"CPython (python-build-standalone)","Version":sys.argv[4],"License":"PSF-2.0","LicenseText":open(sys.argv[5]).read()},
      {"Name":"Marveen (ported into the nisso_memory provider)","Version":"1.55.0","License":"MIT","LicenseText":open(sys.argv[6]).read()},
      {"Name":"Hindsight engine plugin (vectorize-io/hindsight hindsight-integrations/hermes, patched)","Version":sys.argv[8],"License":"MIT","LicenseText":open(sys.argv[7]).read()}]
json.dump(rows,open(sys.argv[1],"w"),indent=1)' "$WORK/licenses-core-runtime.json" "$ENGINE_VERSION" "$repo/LICENSE" \
    "$("$py" -I -c 'import platform;print(platform.python_version())')" "$payload/python/lib/python$minor/LICENSE.txt" \
    "$repo/plugins/memory/nisso_memory/LICENSE-MARVEEN" "$repo/plugins/memory/hindsight/LICENSE" \
    "$("$py" -I -c 'import json,sys;print(json.load(open(sys.argv[1]))["commit"][:12])' "$HERE/hindsight-plugin.lock.json")"
  "$py" -I "$HERE/pack_helpers.py" tool-licenses "$WORK/licenses-core-runtime.json" "$payload/tools"

  # 6b. A connection on node through the engine itself, offline, two starts in a row (mcp_tools_smoke.py).
  "$py" -I "$HERE/mcp_tools_smoke.py" "$payload"

  # Relocation check: no absolute link may point outside the pack.
  if find "$payload" -type l -exec readlink {} \; | grep -q '^/'; then
    echo "absolute symlinks in the payload:" >&2; find "$payload" -type l -exec sh -c 'case "$(readlink "$1")" in /*) echo "$1";; esac' _ {} \; >&2; exit 1
  fi

  local jail_json=""
  if [ "$PLATFORM" = darwin-arm64 ]; then jail_json="\"nissoJail\": \"hermes/$NISSO_JAIL_REL\", "; fi
  cat > "$STAGE/pack.json" <<EOF
{
  "id": "$PACK_ID",
  "kind": "core",
  "hermes": { "version": "$ENGINE_VERSION", "commit": "$full_commit", "entry": "hermes/bin/hermes", "python": "hermes/venv/bin/python3" },
  "plugins": { "nissoMemory": "hermes/$NISSO_MEMORY_REL", ${jail_json}"nissoProjects": "hermes/$NISSO_PROJECTS_REL", "nissoFetch": "hermes/$NISSO_FETCH_REL", "hindsight": "hermes/$HINDSIGHT_PLUGIN_REL", "llmBridge": true },
  "audit": { "gatewayFleetIsolated": $GATEWAY_ISOLATED },
  "updateMechanism": "external"
}
EOF
  echo "core payload: $(dir_size "$payload")"
}

# Hindsight server command: hindsight-api 0.9.1's own entry (console script `hindsight-api` = hindsight_api.main:main;
# `--host` defaults to 0.0.0.0, `--port` to 8888; no data-dir flag: pg0 uses PG0_HOME, which the app sets).
# HINDSIGHT_EXTRAS picks the lock:
#   onnx (default) = slim[embedded-db,local-onnx] + flashrank: ONNX embeddings, ONNX (flashrank) reranker, no torch,
#                    and without claude-agent-sdk (300 MB bundled Claude Code binary; imported lazily only by the
#                    "claude-code" LLM provider, hindsight_api/engine/providers/claude_code_llm.py:118,194,438).
#                    Spec §5 fallback step 1, taken because `all` (torch + mlx) measured 2.44 GB unpacked for memory
#                    alone, over the 2.5 GB disk budget together with core (1.28 GB).
#   all            = slim[all] (torch, sentence-transformers, mlx): the measured over-budget variant.
# The onnx variant starts through `-c` so the providers default to the torch-free ones; hindsight.env can still
# override them (setdefault).
HINDSIGHT_EXTRAS="${HINDSIGHT_EXTRAS:-onnx}"
if [ "$HINDSIGHT_EXTRAS" = onnx ]; then
  HINDSIGHT_CMD_JSON='["{python}", "-c", "import os, runpy; os.environ.setdefault(\"HINDSIGHT_API_EMBEDDINGS_PROVIDER\", \"onnx\"); os.environ.setdefault(\"HINDSIGHT_API_RERANKER_PROVIDER\", \"flashrank\"); runpy.run_module(\"hindsight_api.main\", run_name=\"__main__\", alter_sys=True)", "--host", "127.0.0.1", "--port", "{port}"]'
else
  HINDSIGHT_CMD_JSON='["{python}", "-m", "hindsight_api.main", "--host", "127.0.0.1", "--port", "{port}"]'
fi
HINDSIGHT_HEALTH='/health'

build_memory() {
  local rel=20261021
  local triple pysha
  case "$PLATFORM" in
    darwin-arm64) triple=aarch64-apple-darwin; pysha=a18cc33862b53bd54a148c710def5375c1b47470cccedf817a19c2d211764584 ;;
    linux-x64) triple=x86_64-unknown-linux-gnu; pysha=5ff9f0602ce964a529ed1e8555d3abab6341926d724402ba9a15e9e877191124 ;;
    linux-arm64) triple=aarch64-unknown-linux-gnu; pysha=f53cca8fcd20805bddaa8bff1ef722a6918f8225d37561bd36ad901d13d580af ;;
  esac
  local name="cpython-3.12.15+${rel}-${triple}-install_only.tar.gz"
  fetch "https://github.com/astral-sh/python-build-standalone/releases/download/$rel/$name" "$pysha" "$DL/$name"
  # uv from the core toolchain (same pin); without a core build here, the engine source's own pin (--engine-src).
  UV="${UV:-$WORK/uv/uv}"
  if [ ! -x "$UV" ] && [ -n "$ENGINE_SRC" ]; then
    local uv_url uv_sha
    read -r uv_url uv_sha <<<"$(pm_artifact "$ENGINE_SRC" uv)"
    fetch "$uv_url" "$uv_sha" "$DL/$(basename "$uv_url")"
    mkdir -p "$WORK/uv"
    tar -xzf "$DL/$(basename "$uv_url")" -C "$WORK/uv" --strip-components 1
    UV="$WORK/uv/uv"
  fi
  [ -x "$UV" ] || { echo "uv missing: build core first, give --engine-src, or set UV=<path>" >&2; exit 1; }
  local hs="$STAGE/hindsight"; mkdir -p "$hs"
  tar -xzf "$DL/$name" -C "$hs"   # -> $hs/python
  local py="$hs/python/bin/python3"
  local reqs="$HERE/hindsight-requirements-$HINDSIGHT_EXTRAS.txt"
  [ -f "$reqs" ] || { echo "missing $reqs (generate with: $0 lock-memory)" >&2; exit 1; }
  rm -f "$hs/python/lib/python3.12/EXTERNALLY-MANAGED"
  "$UV" pip install --python "$py" --system --break-system-packages --require-hashes --no-deps \
    --compile-bytecode -r "$reqs"
  "$py" -I "$HERE/pack_helpers.py" patch-hindsight-server "$hs/python/lib/python3.12/site-packages/hindsight_api"
  # Console scripts carry absolute shebangs; the engine starts `{python} -m`, so they are dropped.
  find "$hs/python/bin" -type f ! -name 'python3*' ! -name 'python' -exec sh -c 'head -c 2 "$1" | grep -q "#!" && rm -f "$1"' _ {} \;
  if find "$hs" -type l -exec readlink {} \; | grep -q '^/'; then echo "absolute symlinks in hindsight" >&2; exit 1; fi
  "$py" -I "$HERE/pack_helpers.py" licenses "$WORK/licenses-memory.json" "$hs/python/lib/python3.12/site-packages"
  "$py" -I -c '
import json,sys
json.dump([{"Name":"CPython (python-build-standalone)","Version":"3.12.15","License":"PSF-2.0","LicenseText":open(sys.argv[2]).read()}],open(sys.argv[1],"w"),indent=1)' \
    "$WORK/licenses-memory-runtime.json" "$hs/python/lib/python3.12/LICENSE.txt"

  # Models Hindsight would fetch on first use (owner decision: ship them; the first start must download nothing).
  local models="$hs/models" spec="$HERE/hindsight-models.json"
  mkdir -p "$models" "$DL/models"
  local url sha size dest
  while read -r url sha size dest; do
    fetch "$url" "$sha" "$DL/models/$sha"
    [ "$(file_size "$DL/models/$sha")" = "$size" ] || { echo "size mismatch: $url" >&2; exit 1; }
    mkdir -p "$(dirname "$models/$dest")"
    cp "$DL/models/$sha" "$models/$dest"
  done < <("$py" -I "$HERE/pack_helpers.py" models-plan "$spec")
  "$py" -I "$HERE/pack_helpers.py" models-meta "$spec" "$models" "$WORK/licenses-memory-models.json"
  chmod -R a+rX,go-w "$models"
  # Offline self-check on a read-only copy of the dir: loads every model the way Hindsight does, with downloads
  # impossible (offline flags + a dead proxy), then the dir must be byte-for-byte unchanged (nothing written).
  local before after chk="$WORK/models-check"
  rm -rf "$chk"; mkdir -p "$chk/home" "$chk/tmp"
  before="$(cd "$models" && tree_listing | $SHA256_STREAM)"
  chmod -R a-w "$models"
  (cd "$chk/home" && env -i HOME="$chk/home" PATH=/usr/bin:/bin TMPDIR="$chk/tmp" HF_HOME="$chk/hf-home" \
    HF_HUB_CACHE="$models/hf-hub" TIKTOKEN_CACHE_DIR="$models/tiktoken" HF_HUB_OFFLINE=1 TRANSFORMERS_OFFLINE=1 \
    HTTPS_PROXY=http://127.0.0.1:9 https_proxy=http://127.0.0.1:9 HTTP_PROXY=http://127.0.0.1:9 http_proxy=http://127.0.0.1:9 \
    "$py" -I "$HERE/models_selfcheck.py" "$models") || { chmod -R u+w "$models"; echo "bundled models self-check failed" >&2; exit 1; }
  chmod -R u+w "$models"
  after="$(cd "$models" && tree_listing | $SHA256_STREAM)"
  [ "$before" = "$after" ] || { echo "the self-check wrote into the bundled models dir" >&2; exit 1; }
  echo "models: $(dir_size "$models")"
  cat > "$STAGE/pack.json" <<EOF
{
  "id": "$PACK_ID",
  "kind": "memory",
  "hindsight": { "version": "$HINDSIGHT_VERSION", "python": "hindsight/python/bin/python3", "cmd": $HINDSIGHT_CMD_JSON, "health": "$HINDSIGHT_HEALTH",
    "models": { "hfHubCache": "hindsight/models/hf-hub", "flashrankCache": "hindsight/models/flashrank", "tiktokenCache": "hindsight/models/tiktoken" } },
  "audit": { "gatewayFleetIsolated": false },
  "updateMechanism": "external"
}
EOF
  echo "memory payload: $(dir_size "$hs")"
}

# The local embedder for nisso_memory. It runs inside the engine (the core venv: numpy, packaging, protobuf), so the site
# dir is built for the core's CPython and installed without dependencies. Pruned: what `import onnxruntime` and an
# InferenceSession never load (the C-API dylib, which the pybind module does not link; the transformers/quantization/
# tools Python helpers; console scripts).
build_memory_local() {
  local core="${CORE_PAYLOAD:-$WORK/stage-core/hermes}"
  local py="$core/python/bin/python3" vpy="$core/venv/bin/python3"
  [ -x "$py" ] && [ -x "$vpy" ] || { echo "core payload missing: build core in this --work first, or set CORE_PAYLOAD=<core pack>/hermes" >&2; exit 1; }
  UV="${UV:-$WORK/uv/uv}"
  [ -x "$UV" ] || { echo "uv missing: build core first, or set UV=<path>" >&2; exit 1; }
  local minor; minor="$("$py" -I -c 'import sys;print(f"{sys.version_info[0]}.{sys.version_info[1]}")')"
  local loc="$STAGE/local"; mkdir -p "$loc/site" "$loc/model"
  "$UV" pip install --python "$py" --require-hashes --no-deps --compile-bytecode --target "$loc/site" \
    -r "$HERE/memory-local-requirements.txt"
  rm -rf "$loc/site/bin" "$loc/site/onnxruntime/transformers" "$loc/site/onnxruntime/quantization" "$loc/site/onnxruntime/tools"
  rm -f "$loc/site/onnxruntime/capi/"libonnxruntime.*.dylib
  if find "$loc" -type l -exec readlink {} \; | grep -q '^/'; then echo "absolute symlinks in memory-local" >&2; exit 1; fi
  "$py" -I "$HERE/pack_helpers.py" licenses "$WORK/licenses-memory-local.json" "$loc/site"
  echo '[]' > "$WORK/licenses-memory-local-runtime.json"

  local spec="$HERE/memory-local-models.json" url sha size dest
  mkdir -p "$DL/models"
  while read -r url sha size dest; do
    fetch "$url" "$sha" "$DL/models/$sha"
    [ "$(file_size "$DL/models/$sha")" = "$size" ] || { echo "size mismatch: $url" >&2; exit 1; }
    cp "$DL/models/$sha" "$loc/model/$dest"
  done < <("$py" -I "$HERE/pack_helpers.py" models-plan "$spec")
  "$py" -I "$HERE/pack_helpers.py" models-meta "$spec" "$loc/model" "$WORK/licenses-memory-local-models.json"
  chmod -R a+rX,go-w "$loc"

  # The question is asked in Hungarian and in English: the model must work across languages.
  # Self-check: nisso_memory's own LocalE5Embedder (from this checkout, nothing of the engine) embeds on the core venv's
  # interpreter with the pruned site dir, offline, without writing into the pack.
  local chk="$WORK/memory-local-check"; rm -rf "$chk"; mkdir -p "$chk"
  (cd "$chk" && env -i HOME="$chk" PATH=/usr/bin:/bin TMPDIR="$chk" PYTHONDONTWRITEBYTECODE=1 \
    HTTPS_PROXY=http://127.0.0.1:9 HTTP_PROXY=http://127.0.0.1:9 "$vpy" -I -c '
import math, struct, sys
sys.path.append(sys.argv[1])
from nisso_memory.embedders import LocalE5Embedder
e = LocalE5Embedder(sys.argv[2])
vs = e.embed(["ki a könyvelő", "who does our accounting"], "query") + e.embed(["A könyvelőnk Kiss Anna."], "passage")
assert len(vs) == 3 and all(len(v) == 384 * 4 for v in vs), [len(v) for v in vs]
f = [struct.unpack("<384f", v) for v in vs]
assert all(abs(math.sqrt(sum(x * x for x in a)) - 1) < 1e-3 for a in f)
print("memory-local embed ok:", e.identity, "cos(hu,passage) =", round(sum(a * b for a, b in zip(f[0], f[2])), 3))
' "$APP/engine/plugins" "$loc") || { echo "memory-local self-check failed" >&2; exit 1; }
  rm -rf "$chk"

  cat > "$STAGE/pack.json" <<EOF2
{
  "id": "$PACK_ID",
  "kind": "memory-local",
  "local": { "site": "local/site", "model": "local/model", "python": "$minor" },
  "audit": { "gatewayFleetIsolated": false },
  "updateMechanism": "external"
}
EOF2
  echo "memory-local site: $(dir_size "$loc/site"), model: $(dir_size "$loc/model")"
}

"build_${KIND//-/_}"

# Notices for this pack (the gate runs in notices.mjs; a violation fails the build).
pips=(--pip "$WORK/licenses-$KIND.json" --pip "$WORK/licenses-$KIND-runtime.json")
[ "$KIND" = memory ] && pips+=(--model "$WORK/licenses-memory-models.json")
[ "$KIND" = memory-local ] && pips+=(--model "$WORK/licenses-memory-local-models.json")
node "$HERE/notices.mjs" "${pips[@]}" --check
node "$HERE/notices.mjs" "${pips[@]}" --out "$STAGE/THIRD_PARTY_NOTICES"

ARCHIVE="$OUT/engine-$PLATFORM-$KIND.tar.xz"
rm -f "$ARCHIVE"
echo "unpacked: $(dir_size "$STAGE")"
node "$HERE/verify-pack.mjs" --budget "$KIND" "$(du -sk "$STAGE" | awk '{print $1}')"
if [ "$PLATFORM" = darwin-arm64 ]; then
  (cd "$STAGE" && COPYFILE_DISABLE=1 XZ_OPT="-9 -T0" /usr/bin/tar -cJf "$ARCHIVE" .)
else
  # GNU tar: stable order, no build-container owner names.
  (cd "$STAGE" && XZ_OPT="-9 -T0" tar --sort=name --owner=0 --group=0 --numeric-owner -cJf "$ARCHIVE" .)
fi
SHA="$(sha256_of "$ARCHIVE")"
SIZE="$(file_size "$ARCHIVE")"
echo "$SHA" > "$ARCHIVE.sha256"
if [ -n "${ENGINE_SIGNING_KEY:-}" ]; then
  printf '%s' "$SHA" | xxd -r -p > "$WORK/digest.bin"
  openssl pkeyutl -sign -inkey "$ENGINE_SIGNING_KEY" -rawin -in "$WORK/digest.bin" | base64 > "$ARCHIVE.sig"
fi
printf '{ "id": "%s", "kind": "%s", "file": "%s", "sha256": "%s", "size": %s, "unpackedKB": %s }\n' \
  "$PACK_ID" "$KIND" "$(basename "$ARCHIVE")" "$SHA" "$SIZE" "$(du -sk "$STAGE" | awk '{print $1}')" > "$ARCHIVE.json"
cat "$ARCHIVE.json"
