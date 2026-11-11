#!/bin/bash
# Build MemoTify. Run from anywhere.
#   ./build.sh          -> glasses .gmp + phone .mmpkg into releases/   [default]
#   ./build.sh glass    -> glasses plugin only
#   ./build.sh phone    -> phone .mmpkg only
# The glasses plugin is compiled by the real SDK; the source of truth stays here
# and is mirrored into the SDK examples tree so Studio can discover it.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
SDK="${MEMOMIND_SDK:-$HOME/Documents/memomind plugins/plugin-open-platform}"
NAME=memotify_hud
EX="$SDK/GlassSDK/examples/$NAME"
OUT="$SDK/GlassSDK/build-host/.build/$NAME"
ARTIFACTS=("$NAME.gmp" "$NAME.review.json" "$NAME.review-source.enc")
VERSION=$(python3 -c "import json;print(json.load(open('$HERE/phone-plugin/manifest.json'))['version'])")

TARGET="${1:-all}"
case "$TARGET" in all|glass|phone) ;; *) echo "build.sh: unknown target '$TARGET'" >&2; exit 2 ;; esac

build_glass() {
  test -d "$SDK/GlassSDK" || { echo "build.sh: SDK not found at $SDK" >&2; exit 1; }
  mkdir -p "$EX"
  rsync -a --delete --exclude sim --exclude .build --exclude .DS_Store "$HERE/glasses-plugin/" "$EX/"
  ( cd "$SDK/GlassSDK" && python3 build.py build --example "$NAME" )
  for f in "${ARTIFACTS[@]}"; do
    test -f "$OUT/$f" || { echo "build.sh: missing Studio artifact $OUT/$f" >&2; exit 1; }
  done
  mkdir -p "$HERE/releases"
  # Studio loads all three from beside the manifest; a lone .gmp fails at run
  # time with "Missing build review snapshot".
  for f in "${ARTIFACTS[@]}"; do
    cp "$OUT/$f" "$HERE/releases/"
    cp "$OUT/$f" "$EX/"
  done
  # Always report size + identity. The SDK's build is incremental, so a no-op
  # run prints only "Built ..." with no `packed XIP` size line, which makes a
  # perfectly good cached artifact look suspicious. Restate it unconditionally.
  echo "OK -> releases/$NAME.gmp  ($(wc -c < "$OUT/$NAME.gmp" | tr -d ' ') B, sha $(shasum "$OUT/$NAME.gmp" | cut -c1-12))"
  if [ -f "$SDK/GlassSDK/build-host/.build/darwin-arm64/artifacts/$NAME/$NAME.elf" ]; then
    echo "     .bss/.data: $(
      "$HOME/Library/Caches/GMPluginSDK/toolchains"/xpack-riscv-none-elf-gcc-*/bin/riscv-none-elf-size \
        "$SDK/GlassSDK/build-host/.build/darwin-arm64/artifacts/$NAME/$NAME.elf" 2>/dev/null | tail -1 || echo 'n/a'
    )"
  fi
}

build_phone() {
  mkdir -p "$HERE/releases"
  # Studio lists a phone plugin only from PhoneSDK/examples/<rel>/manifest.json.
  PHONE_EX="$SDK/PhoneSDK/examples/memotify"
  mkdir -p "$PHONE_EX"
  rsync -a --delete --exclude '*.mmpkg' --exclude .DS_Store "$HERE/phone-plugin/" "$PHONE_EX/"
  node "$SDK/PhoneSDK/tools/build-mmpkg.mjs" "$HERE/phone-plugin" "$HERE/releases/memotify-$VERSION.mmpkg"
  echo "OK -> releases/memotify-$VERSION.mmpkg"
}

case "$TARGET" in
  all)   build_glass; build_phone ;;
  glass) build_glass ;;
  phone) build_phone ;;
esac

# Studio validates the SELECTED directory for a complete PhoneSDK, which only the
# SDK workspace has. Selecting this repo fails with "missing or incomplete PhoneSDK".
cat <<EOF

Import into MemoMind Plugin Studio
  Import workspace -> $SDK
                      (NOT $HERE - it has no PhoneSDK/, Studio will reject it)
  or Import package -> $HERE/releases/$NAME.gmp   (glasses plugin only, no workspace needed)
EOF
