#!/bin/bash
# Build a Linux engine pack for the VPS server pack, inside a Docker container, from the same pins as the Mac packs
# (app/engine.lock.json, the engine's own pm/lock.json for CPython and uv, the same bundled plugins).
#
#   scripts/engine/build-pack-linux.sh <x64|arm64> <core|memory|memory-local> --work <dir> --out <dir> [--engine-src <git clone>] [--gateway-isolated]
#
# --gateway-isolated is passed through to build-pack.sh (the core's audit attestation, as for the Mac core). The
# Linux core must carry the same pack id as the Mac core (PACK_REV): the two machines' Nissos refuse to sync config
# across different core packs (spec 2026-12-12 §12).
#
# It runs build-pack.sh unchanged inside BUILD_IMAGE (Debian 12 with Node; glibc 2.36, so every wheel uv picks runs on
# the VPS targets: Debian 12+ and Ubuntu 24.04). The app checkout and --engine-src are mounted read-only; only --work
# and --out are written. On an arm64 Mac, x64 runs under emulation (slow, but the same script). Nothing is signed in
# the container: sign the archive on the host (ENGINE_SIGNING_KEY never enters the container).
# Output: <out>/engine-linux-<arch>-<kind>.tar.xz (+ .sha256, .json).
set -euo pipefail

ARCH="${1:-}"; shift || true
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
# node:22-bookworm (Debian 12, Node 22, git, curl, python3, xz), pinned by each platform's own manifest digest (Docker
# Desktop's image store keeps one platform per digest, so the multi-arch index digest cannot serve both).
case "$ARCH" in
  x64) DOCKER_PLATFORM=linux/amd64; IMAGE_DIGEST=sha256:d3f9b422a9bdb6b3fd243ea1965f668f136163d2df6c37ae2821302825c94e41 ;;
  arm64) DOCKER_PLATFORM=linux/arm64; IMAGE_DIGEST=sha256:1a5041bdc97d2da5db7888809f8170d52df3f3e3cd8e5fafa209e74b55f7d97b ;;
  *) echo "usage: $0 x64|arm64 core|memory|memory-local --work <dir> --out <dir> [--engine-src <dir>] [--gateway-isolated]" >&2; exit 2 ;; esac
case "$KIND" in core|memory|memory-local) ;; *) echo "kind: core, memory or memory-local" >&2; exit 2 ;; esac
[ -n "$WORK" ] && [ -n "$OUT" ] || { echo "--work and --out are required" >&2; exit 2; }

BUILD_IMAGE="${BUILD_IMAGE:-node@$IMAGE_DIGEST}"

HERE="$(cd "$(dirname "$0")" && pwd)"
APP="$(cd "$HERE/../.." && pwd)"
mkdir -p "$WORK" "$OUT"
WORK="$(cd "$WORK" && pwd)"; OUT="$(cd "$OUT" && pwd)"
mounts=(-v "$APP:/src/app:ro" -v "$WORK:/work" -v "$OUT:/out")
args=("$KIND" --work /work --out /out)
if [ -n "$ENGINE_SRC" ]; then
  ENGINE_SRC="$(cd "$ENGINE_SRC" && pwd)"
  mounts+=(-v "$ENGINE_SRC:/engine-src:ro")
  args+=(--engine-src /engine-src)
fi
[ "$GATEWAY_ISOLATED" = true ] && args+=(--gateway-isolated)

# The mounted git dirs belong to the host user: let git read them (safe.directory), without a global gitconfig.
exec docker run --rm --platform "$DOCKER_PLATFORM" "${mounts[@]}" \
  -e PACK_REV="${PACK_REV:-1}" -e CORE_PAYLOAD="${CORE_PAYLOAD:-}" \
  -e GIT_CONFIG_COUNT=1 -e GIT_CONFIG_KEY_0=safe.directory -e GIT_CONFIG_VALUE_0='*' \
  "$BUILD_IMAGE" bash /src/app/scripts/engine/build-pack.sh "${args[@]}"
