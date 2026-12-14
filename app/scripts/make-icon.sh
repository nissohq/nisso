#!/bin/bash
# Regenerates build/icon.icns (macOS: sips + iconutil, an iconset 16-512 @1x and @2x) from build/icon.png (a 1024 px
# tile: the public tree's brand, written by the export) or else build/icon.svg (the private tree).
set -euo pipefail
cd "$(dirname "$0")/.."
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
if [ -f build/icon.png ]; then
  cp build/icon.png "$tmp/base.png"
else
  sips -s format png build/icon.svg --out "$tmp/base.png" >/dev/null
fi
set_dir="$tmp/icon.iconset"
mkdir "$set_dir"
for s in 16 32 128 256 512; do
  sips -z "$s" "$s" "$tmp/base.png" --out "$set_dir/icon_${s}x${s}.png" >/dev/null
  d=$((s * 2))
  sips -z "$d" "$d" "$tmp/base.png" --out "$set_dir/icon_${s}x${s}@2x.png" >/dev/null
done
iconutil -c icns "$set_dir" -o build/icon.icns
echo "build/icon.icns"
