#!/bin/bash
# Run every pure-JS test suite. Usage: ./tests/run-all.sh
set -euo pipefail
cd "$(dirname "$0")/.."
fail=0
for t in tests/test_*.mjs; do
  [ -e "$t" ] || continue
  echo "== $t"
  node "$t" || fail=1
done
for t in tests/test_*.sh; do
  [ -e "$t" ] || continue
  echo "== $t"
  bash "$t" || fail=1
done
exit "$fail"
