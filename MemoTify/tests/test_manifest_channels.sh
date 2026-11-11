#!/bin/bash
# The phone manifest's device.messaging channel scope must exactly match the
# channels the codec actually uses, or a send fails with PERMISSION_DENIED.
set -euo pipefail
cd "$(dirname "$0")/.."
out=$(node -e '
import("./phone-plugin/memotify-codec.js").then(async (m) => {
  const fs = await import("node:fs");
  const mf = JSON.parse(fs.readFileSync("phone-plugin/manifest.json", "utf8"));
  const declared = mf.permissions.find((p) => p.name === "device.messaging")
    .scope.channels.slice().sort((a, b) => a - b);
  const used = Object.values(m.CH).slice().sort((a, b) => a - b);
  console.log(JSON.stringify(declared) === JSON.stringify(used)
    ? "CHANNELS-OK" : `MISMATCH declared=${declared} used=${used}`);
});')
echo "$out"
case "$out" in *CHANNELS-OK*) exit 0 ;; *) exit 1 ;; esac
