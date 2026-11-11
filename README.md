# MemoMind-PluginDev

MemoMind One plugin projects. SDK is expected at `~/Documents/memomind plugins/plugin-open-platform`
(override with `MEMOMIND_SDK=/path`).

## MemoTify — sing along with Spotify on the glasses

```
MemoTify/
├── phone-plugin/    PhoneSDK web plugin (.mmpkg): Spotify PKCE auth, lyric clock, HUD settings
├── glasses-plugin/  GlassSDK C plugin (.gmp): renderer only, no network, no credentials
├── tests/           Node + shell contract tests (no device needed)
├── protocol.md      sanjustin.memotify v1.0 wire contract
└── build.sh         ./build.sh [all|glass|phone] -> releases/
```

The phone owns **all** state (Spotify playback, lyric timing, appearance); the glasses plugin is a
stateless renderer that only lays out what it is told and reports its geometry back.

### Build and test
```sh
cd MemoTify
./tests/run-all.sh      # 5 suites, 29 assertions, exit 0
./build.sh              # releases/memotify_hud.gmp + releases/memotify-0.1.0.mmpkg
```

### Simulate the HUD without glasses
```sh
cd MemoTify/glasses-plugin/sim
cc -g -fsanitize=address,undefined \
   -I"$HOME/Documents/memomind plugins/plugin-open-platform/GlassSDK/include" \
   -o sim sim_host.c ../memotify_hud.c && ./sim
```
Writes `frame_*.pgm` reference frames (600×350, GRAY_4 levels 0..15).

### Preview the phone UI
```sh
node "$HOME/Documents/memomind plugins/plugin-open-platform/PhoneSDK/tools/run-browser-studio.mjs" \
  --plugin "$PWD/MemoTify/phone-plugin"
```
Open **http://127.0.0.1:4173/** (the plugin itself is mounted at `/plugin/`, but load the Studio
root — it frames the plugin and provides the bridge). Tick every permission in the
*插件权限调试授权* dialog and press *按所选权限启动*; required permissions must all be granted or the
plugin will not start.

### Spotify setup (one-time, by the user)
1. developer.spotify.com/dashboard → create an app → copy the **Client ID** (never a secret).
2. Add redirect URI exactly `https://example.org/callback` — it is never served; the code is pasted
   back. A web plugin cannot receive a custom-scheme redirect, hence the copy-paste PKCE flow.
3. In MemoTify: paste the Client ID → *Sign in with Spotify* → open the URL → approve → paste the
   redirected address back → *Finish sign-in*.

### Install on the glasses
Glasses plugin, easiest path: Studio → **Import package** → `releases/memotify_hud.gmp`.
Full workspace: Studio → **Import workspace** → select `plugin-open-platform` (NOT this repo — a
hand-assembled standalone SDK copy is rejected with `missing or incomplete PhoneSDK`). `build.sh`
already mirrors both plugins into the SDK's `GlassSDK/examples/memotify_hud/` and
`PhoneSDK/examples/memotify/` so Studio discovers them.

Phone plugin: install `releases/memotify-0.1.0.mmpkg` via the official app's
Settings → Memo Lab → **Developer Workspace**.

Expected first-run order on hardware: start music → connect glasses → launch *MemoTify HUD*.
The HUD shows `Waiting for phone...` until the phone's first `CH_TRACK` arrives; because the plugin
re-sends `HELLO` every ~1 s and the phone answers every `HELLO` that arrives while it has no
confirmed delivery, launching the HUD mid-song recovers on its own within a couple of seconds.

### Verification status
Verified on the Mac:
- 5 test suites green (codec 15, lyrics 7, Spotify 7, C-constant guard, manifest-channel guard).
- `.gmp` compiles for RISC-V (Flash 6876/512000 B, static RAM 1540 B) with all three Studio artifacts.
- Simulator renders 4 frames under ASan/UBSan with no report.
- `.mmpkg` packages (8 files, 23934 B).
- Phone plugin actually **runs** in Browser Studio: `runtime.ready` → config load →
  `device.subscribeEvents(['button','connection'])` → `plugin.sendMessage` ch 19712 (PING);
  changing a setting persists to storage and emits a 6-byte `CH_UI` on ch 19717, bridge-accepted.

**Not** verified: on-glasses rendering, real Spotify playback end-to-end, Bluetooth delivery to the
glasses. Those need the device.
