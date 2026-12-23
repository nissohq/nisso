#!/bin/bash
# Build the VPS server pack (spec 30 §1) for one Linux arch, as add-vps.ts / install-plan.ts expect it:
#
#   scripts/server/build-server-pack.sh <x64|arm64> --engine <engine-linux-<arch>-core.tar.xz> --engine-src <git clone>
#       --work <dir> --out <dir> [--app-id hermesapp]
#
# <out>/server-linux-<arch>.tar.zst: a GNU tar (zstd) of brain-app/ (the headless brain, `pnpm build:server`,
# with the web UI for phones and the VPS view in renderer/, the speech recogniser for linux-<arch> in node_modules/, from
# npm and checked against pnpm-lock.yaml, and the npm notices), node/
# (the Node runtime the engine's own pm/lock.json pins for linux-<arch>, sha256-checked; bin/node and its licence only),
# engine-pack/ (the Linux core pack from scripts/engine/build-pack-linux.sh, as is), edge/ (Caddy, spec https pairing
# §7.3: the pinned official release for linux-<arch>, downloaded inside the container and checked against both the
# pin below and the release's published checksums; its LICENSE and THIRD_PARTY_NOTICES beside it) and units/
# (src/core/vps/units.ts serverPackUnits). Paths are relative (`brain-app/index.mjs`, ...): the install extracts it into /home/hermesapp.
# Plus .sha256 and .json, and .sig when ENGINE_SIGNING_KEY names the ed25519 PEM private key (base64 of the signature
# over the 32 raw sha256 bytes, the engine packs' rule).
#
# The tree is assembled inside a Linux container (case-sensitive, GNU tar), never extracted on the Mac's filesystem.
set -euo pipefail

ARCH="${1:-}"; shift || true
ENGINE=""; ENGINE_SRC=""; WORK=""; OUT=""; APP_ID=hermesapp
while [ $# -gt 0 ]; do
  case "$1" in
    --engine) ENGINE="$2"; shift 2 ;;
    --engine-src) ENGINE_SRC="$2"; shift 2 ;;
    --work) WORK="$2"; shift 2 ;;
    --out) OUT="$2"; shift 2 ;;
    --app-id) APP_ID="$2"; shift 2 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done
case "$ARCH" in x64|arm64) ;; *) echo "usage: $0 x64|arm64 --engine <tar.xz> --engine-src <dir> --work <dir> --out <dir>" >&2; exit 2 ;; esac
[ -f "$ENGINE" ] && [ -d "$ENGINE_SRC/.git" ] && [ -n "$WORK" ] && [ -n "$OUT" ] || { echo "--engine, --engine-src, --work and --out are required" >&2; exit 2; }
command -v zstd >/dev/null || { echo "zstd missing" >&2; exit 2; }

HERE="$(cd "$(dirname "$0")" && pwd)"
APP="$(cd "$HERE/../.." && pwd)"
mkdir -p "$WORK" "$OUT"
WORK="$(cd "$WORK" && pwd)"; OUT="$(cd "$OUT" && pwd)"
ENGINE="$(cd "$(dirname "$ENGINE")" && pwd)/$(basename "$ENGINE")"
PLATFORM="linux-$ARCH"
# The edge (D45): the official Caddy release, pinned by version and by the SHA-512 its checksums file publishes.
CADDY_VERSION=2.11.9
case "$ARCH" in
  x64) CADDY_ARCH=amd64; CADDY_SHA512=0e85544340290a16ce4bfb76fe7d65e9de1bf3a6e67f5ccfff30b30d27ea4c73e078077b7bf3e58ae60b6b12e44327705287059c775bca5782e8ee85ea7edd75 ;;
  arm64) CADDY_ARCH=arm64; CADDY_SHA512=9e5e76d7888542924de2c25353ae87c5f77e2a22c5b1198633cae13688922282e05383d142599205c88d8d80eee5e967d291214d7abce4835329a191b20dd6e0 ;;
esac
CADDY_BASE="https://github.com/caddyserver/caddy/releases/download/v$CADDY_VERSION"
ENGINE_COMMIT="$(node -e "console.log(require(process.argv[1]).hermes.commit)" "$APP/engine.lock.json")"
# The Linux build image (scripts/engine/build-pack-linux.sh), on this Mac's own arch: the assembly runs no target code.
IMAGE="node@sha256:1a5041bdc97d2da5db7888809f8170d52df3f3e3cd8e5fafa209e74b55f7d97b"; IMAGE_PLATFORM=linux/arm64
[ "$(uname -m)" = arm64 ] || { IMAGE="node@sha256:d3f9b422a9bdb6b3fd243ea1965f668f136163d2df6c37ae2821302825c94e41"; IMAGE_PLATFORM=linux/amd64; }

# 1. The headless brain and the units, from this checkout.
(cd "$APP" && pnpm -s build:server >/dev/null)
[ -f "$APP/out/server/index.mjs" ] && [ -f "$APP/out/server/dictation-worker.mjs" ] || { echo "no out/server/index.mjs or dictation-worker.mjs" >&2; exit 1; }
# The web UI the brain serves to phones and to the Mac's VPS view (out/renderer), and the notices of what it bundles.
(cd "$APP" && npx electron-vite build >/dev/null)
[ -f "$APP/out/renderer/mobile.html" ] || { echo "no out/renderer/mobile.html" >&2; exit 1; }
[ -f "$APP/out/renderer/desktop.html" ] || { echo "no out/renderer/desktop.html" >&2; exit 1; }
(cd "$APP" && pnpm -s licenses list --prod --json | node scripts/engine/notices.mjs --npm - --model scripts/engine/dictation-model.json --out "$WORK/npm-notices.txt" >/dev/null)
(cd "$APP" && npx vite build --ssr scripts/server/units-json.ts --outDir out/units-json --emptyOutDir >/dev/null)
node "$APP/out/units-json/units-json.js" "$APP_ID" > "$WORK/units.json"

# 2. Node, as the engine pins it for this platform.
read -r NODE_URL NODE_SHA <<<"$(git -C "$ENGINE_SRC" show "$ENGINE_COMMIT:pm/lock.json" | node -e '
let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const a=JSON.parse(s).packages.node.artifacts[process.argv[1]];console.log(a.url,a.sha256)})' "$PLATFORM")"
NODE_TAR="$WORK/$(basename "$NODE_URL")"
if [ ! -f "$NODE_TAR" ]; then curl -fL --retry 8 --retry-all-errors --retry-delay 5 -o "$NODE_TAR.part" "$NODE_URL"; mv "$NODE_TAR.part" "$NODE_TAR"; fi
[ "$(shasum -a 256 "$NODE_TAR" | awk '{print $1}')" = "$NODE_SHA" ] || { echo "sha256 mismatch: $NODE_TAR" >&2; rm -f "$NODE_TAR"; exit 1; }

# 3. The speech recogniser and its library for this platform (pnpm installs only this Mac's), as pnpm-lock.yaml pins them.
NPM_TARS="$WORK/npm-$ARCH"
rm -rf "$NPM_TARS"; mkdir -p "$NPM_TARS"
for PKG in sherpa-onnx-node "sherpa-onnx-$PLATFORM"; do
  read -r PKG_VERSION PKG_INTEGRITY <<<"$(cd "$APP" && node -e '
const lock=require("yaml").parse(require("fs").readFileSync("pnpm-lock.yaml","utf8")).packages;
const [k]=Object.keys(lock).filter(k=>k.startsWith(process.argv[1]+"@"));console.log(k.slice(process.argv[1].length+1),lock[k].resolution.integrity)' "$PKG")"
  curl -fsSL --retry 8 --retry-all-errors --retry-delay 5 -o "$NPM_TARS/$PKG.tgz" "https://registry.npmjs.org/$PKG/-/$PKG-$PKG_VERSION.tgz"
  [ "sha512-$(openssl dgst -sha512 -binary "$NPM_TARS/$PKG.tgz" | openssl base64 -A)" = "$PKG_INTEGRITY" ] || { echo "sha512 mismatch: $PKG" >&2; exit 1; }
done

# 4. Assemble (scripts/server/pack.mjs checks the engine pack's nisso_memory) and tar inside the container; zstd here.
FILE="server-$PLATFORM.tar.zst"
ARCHIVE="$OUT/$FILE"
rm -f "$ARCHIVE" "$ARCHIVE".*
docker run --rm -i --platform "$IMAGE_PLATFORM" \
  -e CADDY_VERSION="$CADDY_VERSION" -e CADDY_ARCH="$CADDY_ARCH" -e CADDY_SHA512="$CADDY_SHA512" -e CADDY_BASE="$CADDY_BASE" \
  -v "$APP:/src/app:ro" -v "$ENGINE:/in/engine.tar.xz:ro" -v "$NODE_TAR:/in/node.tar.xz:ro" -v "$WORK/units.json:/in/units.json:ro" \
  -v "$WORK/npm-notices.txt:/in/npm-notices.txt:ro" -v "$NPM_TARS:/in/npm:ro" \
  "$IMAGE" bash -euo pipefail -c '
    mkdir -p /tmp/in/engine /tmp/in/node-full /tmp/in/node/bin /tmp/in/edge /tmp/caddy
    # The edge: download, then the published checksum must equal the pin and the archive must match it.
    A="caddy_${CADDY_VERSION}_linux_${CADDY_ARCH}.tar.gz"
    curl -fsSL --retry 8 --retry-all-errors --retry-delay 5 -o "/tmp/caddy/$A" "$CADDY_BASE/$A" >&2
    curl -fsSL --retry 8 --retry-all-errors --retry-delay 5 -o /tmp/caddy/checksums.txt "$CADDY_BASE/caddy_${CADDY_VERSION}_checksums.txt" >&2
    published=$(awk -v f="$A" "\$2 == f { print \$1 }" /tmp/caddy/checksums.txt)
    [ "$published" = "$CADDY_SHA512" ] || { echo "caddy: the published checksum is not the pinned one" >&2; exit 1; }
    printf "%s  %s\n" "$CADDY_SHA512" "/tmp/caddy/$A" | sha512sum -c --status - || { echo "caddy: sha512 mismatch" >&2; exit 1; }
    tar -xzf "/tmp/caddy/$A" -C /tmp/in/edge caddy LICENSE
    chmod 0755 /tmp/in/edge/caddy
    node /src/app/scripts/server/edge-notices.mjs --version "$CADDY_VERSION" --arch "$CADDY_ARCH" --sha512 "$CADDY_SHA512" \
      --url "$CADDY_BASE/$A" --binary /tmp/in/edge/caddy --out /tmp/in/edge/THIRD_PARTY_NOTICES
    tar -xJf /in/engine.tar.xz -C /tmp/in/engine
    tar -xJf /in/node.tar.xz -C /tmp/in/node-full --strip-components 1
    cp -p /tmp/in/node-full/bin/node /tmp/in/node/bin/node
    cp -p /tmp/in/node-full/LICENSE /tmp/in/node/LICENSE
    for t in /in/npm/*.tgz; do
      d="/tmp/in/npm/$(basename "$t" .tgz)"
      mkdir -p "$d"
      tar -xzf "$t" -C "$d" --strip-components 1
    done
    cp -R /src/app/engine/plugins/claude-subscription-directsdk /tmp/in/claude-subscription-directsdk
    find /tmp/in/claude-subscription-directsdk -name __pycache__ -prune -exec rm -rf {} +
    node /src/app/scripts/server/pack.mjs --server-build /src/app/out/server --node-dir /tmp/in/node \
      --engine-pack /tmp/in/engine --edge-dir /tmp/in/edge --web-dir /src/app/out/renderer --npm-dir /tmp/in/npm --provider-dir /tmp/in/claude-subscription-directsdk --units /in/units.json --out /tmp/pack >/dev/null
    install -m 0644 /in/npm-notices.txt /tmp/pack/brain-app/THIRD_PARTY_NOTICES.txt
    test -x /tmp/pack/engine-pack/hermes/bin/hermes && test -f /tmp/pack/brain-app/index.mjs && test -f /tmp/pack/brain-app/dictation-worker.mjs && test -f /tmp/pack/brain-app/node_modules/sherpa-onnx-node/package.json && test -f /tmp/pack/brain-app/renderer/mobile.html && test -f /tmp/pack/brain-app/renderer/desktop.html && test -f /tmp/pack/brain-app/engine-plugins/claude-subscription-directsdk/plugin.yaml && test -x /tmp/pack/node/bin/node && test -x /tmp/pack/edge/caddy
    tar -C /tmp/pack --sort=name --owner=0 --group=0 --numeric-owner -cf - brain-app node engine-pack edge units
  ' | zstd -q -19 -T0 -o "$ARCHIVE"

SHA="$(shasum -a 256 "$ARCHIVE" | awk '{print $1}')"
SIZE="$(/usr/bin/stat -f %z "$ARCHIVE")"
CORE_ID="$(tar -xJOf "$ENGINE" ./pack.json | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).id))')"
echo "$SHA" > "$ARCHIVE.sha256"
if [ -n "${ENGINE_SIGNING_KEY:-}" ]; then
  printf '%s' "$SHA" | xxd -r -p > "$WORK/digest.bin"
  openssl pkeyutl -sign -inkey "$ENGINE_SIGNING_KEY" -rawin -in "$WORK/digest.bin" | base64 > "$ARCHIVE.sig"
  rm -f "$WORK/digest.bin"
fi
printf '{ "file": "%s", "platform": "%s", "sha256": "%s", "size": %s, "coreId": "%s", "node": "%s", "caddy": "%s" }\n' \
  "$FILE" "$PLATFORM" "$SHA" "$SIZE" "$CORE_ID" "$(basename "$NODE_URL")" "$CADDY_VERSION" > "$ARCHIVE.json"
cat "$ARCHIVE.json"
