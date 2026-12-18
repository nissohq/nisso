#!/bin/bash
# Builds build/glass.node (native/glass/glass.mm): Liquid Glass behind the tab at the side of the screen. Needs the
# Xcode command line tools. Elsewhere than on a Mac there is nothing to build.
set -euo pipefail
cd "$(dirname "$0")/.."
[ "$(uname)" = Darwin ] || exit 0
[ build/glass.node -nt native/glass/glass.mm ] && exit 0
xcrun clang++ -std=c++17 -fobjc-arc -O2 -Wall -Werror -arch arm64 -mmacosx-version-min=13.0 -bundle -undefined dynamic_lookup \
  -framework AppKit native/glass/glass.mm -o build/glass.node
