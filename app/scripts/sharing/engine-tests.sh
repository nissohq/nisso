#!/bin/bash
# Runs app/engine/engine-tests against the pinned engine, with the nisso_jail, nisso_projects, nisso_memory and nisso_fetch
# (page reader) plugins bundled into it, the boards patched and web_extract patched to use the page reader.
# ENGINE_SRC: a local engine clone to fetch the commit from; it is only read.
# Arguments go to pytest. Nothing here can see the real ~/.hermes: HOME and HERMES_HOME are temp folders.
set -euo pipefail

app="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)"
commit="$(/usr/bin/plutil -extract hermes.commit raw "$app/engine.lock.json")"
python="$(/usr/bin/plutil -extract python.hermes raw "$app/engine.lock.json")"
src="${ENGINE_SRC:-https://github.com/NousResearch/hermes-agent.git}"

work="$(mktemp -d "${TMPDIR:-/tmp}/nisso-engine-tests.XXXXXX")"
work="$(cd "$work" && pwd -P)"
trap 'rm -rf "$work"' EXIT

# Only that commit, without its history.
git init --quiet "$work/hermes"
git -C "$work/hermes" fetch --quiet --depth 1 --no-tags "$src" "$commit"
git -C "$work/hermes" checkout --quiet --detach "$commit"
[ "$(git -C "$work/hermes" rev-parse HEAD)" = "$commit" ]
cp -R "$app/engine/plugins/nisso_jail" "$work/hermes/plugins/nisso_jail"
cp -R "$app/engine/plugins/nisso_projects" "$work/hermes/plugins/nisso_projects"
cp -R "$app/engine/plugins/nisso_memory" "$work/hermes/plugins/memory/nisso_memory"
cp -R "$app/engine/plugins/nisso_fetch" "$work/hermes/plugins/web/nisso_fetch"
python3 -I "$app/scripts/engine/pack_helpers.py" patch-board "$work/hermes"
python3 -I "$app/scripts/engine/pack_helpers.py" patch-web-extract "$work/hermes"
mkdir -p "$work/home/.hermes" "$work/tmp"

# The pinned pyproject.toml needs a newer uv than the one that may be installed.
uv_version="$(/usr/bin/plutil -extract packages.uv.version raw "$work/hermes/pm/lock.json")"
uv_cache="$(uv cache dir)"
uv_python="$(uv python dir)"
path="$(dirname "$(command -v uv)"):/usr/bin:/bin:/usr/sbin:/sbin"

cd "$work/hermes"
# env -i: no key, no TERMINAL_* and no HERMES_* of whoever runs this reaches the tests.
# --extra documents: lxml, which the page reader needs. The pack has it through its extras (documents, ddgs).
engine=(env -i PATH="$path" HOME="$work/home" TMPDIR="$work/tmp" LANG=en_US.UTF-8
  HERMES_HOME="$work/home/.hermes" NISSO_ENGINE_TESTS=1 PYTHONDONTWRITEBYTECODE=1
  UV_CACHE_DIR="$uv_cache" UV_PYTHON_INSTALL_DIR="$uv_python" NISSO_CHAIN="$work/chain.json"
  uvx --quiet --from "uv==$uv_version" uv run --quiet --frozen --python "$python" --group dev --extra documents python)
# The app's own code makes shares for test_share_chain.py. It runs the plugins with the engine's Python, made first.
"${engine[@]}" -c ''
(cd "$app" && NODE_NO_WARNINGS=1 node --input-type=module -e "
  import { runnerImport } from 'vite'
  const { module } = await runnerImport('./scripts/sharing/render-share.ts')
  await module.main(process.argv[1])
" "$work")
"${engine[@]}" -m pytest "$app/engine/engine-tests" "$@"
