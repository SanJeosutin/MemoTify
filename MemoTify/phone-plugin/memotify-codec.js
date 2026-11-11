/*
 * Wire codec for the "sanjustin.memotify" protocol.
 * Authoritative pair: glasses-plugin/memotify_hud.c (#define block) + protocol.md.
 * The phone owns all state; the glasses plugin only renders what it is told.
 * All multi-byte fields are big-endian.
 */
export const CH = Object.freeze({
  PING: 0x4D00,
  TRACK: 0x4D01,
  PROGRESS: 0x4D02,
  LINE: 0x4D03,
  CLOCK: 0x4D04,
  UI: 0x4D05,
  COVER: 0x4D06,
  HELLO: 0x4D80,
});

export const LINE_FLAG = Object.freeze({ NO_ANIM: 0x01, PLACEHOLDER: 0x02 });
export const UI_FLAG = Object.freeze({
  SHOW_BAR: 0x01, SHOW_TIMES: 0x02, SHOW_TRACK: 0x04, INVERT: 0x08,
});

export const PROTO_VERSION = 1;
export const MAX_TRACK_FIELD_BYTES = 120;
export const MAX_LINE_BYTES = 240;

const enc = new TextEncoder();
const clampInt = (v, lo, hi, dflt = lo) => {
  const n = Math.floor(Number(v));
  if (!Number.isFinite(n)) return dflt;
  return n < lo ? lo : n > hi ? hi : n;
};

/** UTF-8 bytes truncated on a code-point boundary, NULs stripped. */
export function utf8Clip(s, maxBytes) {
  const b = enc.encode(String(s ?? '').replace(/\0/g, ''));
  if (b.length <= maxBytes) return b;
  let end = maxBytes;
  while (end > 0 && (b[end] & 0xC0) === 0x80) end--;   // back off a continuation byte
  return b.subarray(0, end);
}

function putU32(out, offset, value) {
  const v = clampInt(value, 0, 0xFFFFFFFF, 0);
  out[offset] = (v >>> 24) & 0xFF;
  out[offset + 1] = (v >>> 16) & 0xFF;
  out[offset + 2] = (v >>> 8) & 0xFF;
  out[offset + 3] = v & 0xFF;
}

/** Payload must be non-empty; the Bridge rejects a zero-length message. */
export const ping = () => new Uint8Array([1]);

export function track(title, artist, durationMs) {
  const t = utf8Clip(title, MAX_TRACK_FIELD_BYTES);
  const a = utf8Clip(artist, MAX_TRACK_FIELD_BYTES);
  const p = new Uint8Array(4 + 1 + t.length + 1 + a.length);
  putU32(p, 0, durationMs);
  p[4] = t.length;
  p.set(t, 5);
  p[5 + t.length] = a.length;
  p.set(a, 6 + t.length);
  return p;
}

export function progress(positionMs, playing) {
  const p = new Uint8Array(5);
  putU32(p, 0, positionMs);
  p[4] = playing ? 1 : 0;
  return p;
}

export function line(text, holdMs, flags) {
  const t = utf8Clip(text, MAX_LINE_BYTES);
  const p = new Uint8Array(5 + t.length);
  putU32(p, 0, holdMs);
  p[4] = clampInt(flags, 0, 0xFF, 0);
  p.set(t, 5);
  return p;
}

export function clock(h, m, s, phoneBatt, phoneChg) {
  return new Uint8Array([
    clampInt(h, 0, 255, 0), clampInt(m, 0, 255, 0), clampInt(s, 0, 255, 0),
    phoneBatt == null || phoneBatt < 0 ? 255 : clampInt(phoneBatt, 0, 255, 255),
    phoneChg ? 1 : 0,
  ]);
}

/**
 * UI configuration — one message carries every appearance setting, so the
 * glasses never hold a partially applied look.
 * chunkMs is the dwell per split chunk of a long line (glasses-side timing);
 * it is sent in deciseconds and clamped to 0.7 s .. 6.0 s. 0 keeps the default.
 */
export function ui(cfg = {}) {
  const flags =
    (cfg.showBar ? UI_FLAG.SHOW_BAR : 0) |
    (cfg.showTimes ? UI_FLAG.SHOW_TIMES : 0) |
    (cfg.showTrack ? UI_FLAG.SHOW_TRACK : 0) |
    (cfg.invert ? UI_FLAG.INVERT : 0);
  const chunkDs = cfg.chunkMs ? clampInt(Math.round(cfg.chunkMs / 100), 7, 60, 25) : 0;
  // Alignment is an enum, not a magnitude: an out-of-range value falls back to
  // LEFT rather than clamping to RIGHT, so junk input can never silently
  // right-align the lyric the user never asked to move.
  const alignRaw = Math.floor(Number(cfg.textAlign));
  const textAlign = Number.isFinite(alignRaw) && alignRaw >= 0 && alignRaw <= 2 ? alignRaw : 0;
  return new Uint8Array([
    clampInt(cfg.fontSize, 0, 2, 1),
    clampInt(cfg.historyLines, 0, 2, 2),
    flags,
    textAlign,
    clampInt(cfg.brightness, 0, 10, 0),
    chunkDs,
  ]);
}

export function parseHello(bytes) {
  if (!bytes || bytes.length < 6) return null;
  const caps = bytes[5];
  return {
    protocol: bytes[0],
    width: (bytes[1] << 8) | bytes[2],
    height: (bytes[3] << 8) | bytes[4],
    caps,
    canBrightness: (caps & 1) !== 0,
    hasBattery: (caps & 2) !== 0,
  };
}
