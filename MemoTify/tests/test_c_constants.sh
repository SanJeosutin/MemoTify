#!/bin/bash
# The JS codec and the C plugin must agree on every channel and flag value.
set -euo pipefail
cd "$(dirname "$0")/.."
C=glasses-plugin/memotify_hud.c
fail=0
check() {  # check <c-define> <hex>
  grep -qE "^#define $1 +0x$2U?" "$C" || { echo "MISMATCH: $C has no $1 = 0x$2"; fail=1; }
}
check CH_PING     4D00
check CH_TRACK    4D01
check CH_PROGRESS 4D02
check CH_LINE     4D03
check CH_CLOCK    4D04
check CH_UI       4D05
check CH_COVER    4D06
check CH_HELLO    4D80
check LINE_NO_ANIM     01
check LINE_PLACEHOLDER 02
check UI_SHOW_BAR      01
check UI_SHOW_TIMES    02
check UI_SHOW_TRACK    04
check UI_INVERT        08
grep -q "#define PROTO_VERSION 1U" "$C" || { echo "MISMATCH: PROTO_VERSION"; fail=1; }
if [ "$fail" = 0 ]; then echo "C-CONSTANTS-OK"; fi
exit "$fail"
