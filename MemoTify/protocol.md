# MemoTify wire protocol — `sanjustin.memotify` v1.0

This file is the human-readable contract. Both `phone-plugin/memotify-codec.js`
and `glasses-plugin/memotify_hud.c` must be diffable against it; the codec's
Node contract tests (`tests/test_codec.mjs`) and the cross-language guard
(`tests/test_c_constants.sh`) exist to keep all three in step.

Envelope: GM `0x0F`/`0x28` down, `0x29` up; body = `INT16 channel` + payload. **All multi-byte fields big-endian.** Strings are UTF-8, truncated on a code-point boundary, no NULs.

| Channel | Hex | Dec (manifest) | Dir | Payload |
| --- | --- | --- | --- | --- |
| `CH_PING` | `0x4D00` | 19712 | → | 1 byte, any value. Plugin replies `HELLO`. |
| `CH_TRACK` | `0x4D01` | 19713 | → | `u32 duration_ms`, `u8 n`, `title[n]`, `u8 m`, `artist[m]` |
| `CH_PROGRESS` | `0x4D02` | 19714 | → | `u32 position_ms`, `u8 playing` |
| `CH_LINE` | `0x4D03` | 19715 | → | `u32 hold_ms` (0 = unknown), `u8 flags`, utf8 text |
| `CH_CLOCK` | `0x4D04` | 19716 | → | `u8 h`, `u8 m`, `u8 s`, `u8 phone_batt` (255 = unknown), `u8 phone_chg` |
| `CH_UI` | `0x4D05` | 19717 | → | `u8 font_size`, `u8 history_lines`, `u8 flags`, `u8 text_align`, `u8 brightness`, `u8 chunk_ds` |
| `CH_COVER` | `0x4D06` | 19718 | → | `u8 width`, `u8 height`, `u8 flags`, 16×`u32` BGRA palette, packed 4-bit indexes |
| `CH_HELLO` | `0x4D80` | 19840 | ← | `u8 proto`, `u16 width`, `u16 height`, `u8 caps` |

- `CH_LINE` flags: `0x01` NO_ANIM (jump, don't animate), `0x02` PLACEHOLDER (dim, never enters history).
- `CH_UI` `font_size`: `0` S, `1` M, `2` L. `history_lines`: `0`–`2`. `text_align`: `0` left, `1` center, `2` right. `brightness`: `0` = restore the user's own setting, `1`–`10` = fixed. `chunk_ds` = dwell per split chunk in deciseconds (`0` = plugin default 25 = 2.5 s), clamped `7`–`60`.
- `CH_UI` `flags`: bit0 `SHOW_BAR`, bit1 `SHOW_TIMES`, bit2 `SHOW_TRACK` (title/artist row), bit3 `INVERT` (white background, dark text).
- `CH_COVER` `flags`: bit0 `CLEAR` — when set, `width`/`height` are 0 and the glasses hide the cover (nothing playing, or art unavailable). Otherwise the body is LVGL `INDEXED_4BIT`: 16 BGRA8888 palette entries (64 bytes) then tightly packed 4-bit indexes, **even x in the high nibble**, row stride `ceil(width/2)`. Max 64×64, so `3 + 64 + 2048 = 2115` bytes — one GM message. The phone decodes the JPEG; the glasses only blit.
- `CH_HELLO` `caps`: bit0 the plugin can control brightness, bit1 the glasses report their own battery.

**Handshake contract** (non-negotiable — this is where the previous project burned days):
the plugin re-sends `HELLO` every ~1 s until a send succeeds and re-arms on every `GM_PLUGIN_EVENT_CONNECTION`; the phone resends **track + progress + UI + clock** on *every* `HELLO` received while it believes the plugin has no track, never on a rising edge of a `present` flag, plus a capped level-triggered watchdog (every 5 s, max 6 tries).
