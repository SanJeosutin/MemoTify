// Contract tests for the sanjustin.memotify wire codec.
// Pure functions only — no DOM, no bridge. Run: node tests/test_codec.mjs
import assert from 'node:assert/strict';
import {
  CH, LINE_FLAG, UI_FLAG,
  utf8Clip, ping, track, progress, line, clock, ui, parseHello,
} from '../phone-plugin/memotify-codec.js';

let pass = 0;
const it = (name, fn) => {
  try { fn(); pass++; console.log(`ok   - ${name}`); }
  catch (e) { console.log(`FAIL - ${name}\n       ${e.message}`); process.exitCode = 1; }
};
const hex = (u8) => [...u8].map((b) => b.toString(16).padStart(2, '0')).join('');

it('channel numbers match memotify_hud.c', () => {
  assert.equal(CH.PING, 0x4D00);
  assert.equal(CH.TRACK, 0x4D01);
  assert.equal(CH.PROGRESS, 0x4D02);
  assert.equal(CH.LINE, 0x4D03);
  assert.equal(CH.CLOCK, 0x4D04);
  assert.equal(CH.UI, 0x4D05);
  assert.equal(CH.COVER, 0x4D06);
  assert.equal(CH.HELLO, 0x4D80);
});

it('PING is a single non-empty byte', () => {
  assert.equal(hex(ping()), '01');
});

it('TRACK is u32 duration, u8 len + title, u8 len + artist', () => {
  const p = track('Hi', 'Yo', 1000);
  assert.equal(hex(p.subarray(0, 4)), '000003e8');
  assert.equal(p[4], 2);
  assert.equal(String.fromCharCode(...p.subarray(5, 7)), 'Hi');
  assert.equal(p[7], 2);
  assert.equal(String.fromCharCode(...p.subarray(8, 10)), 'Yo');
  assert.equal(p.length, 10);
});

it('TRACK length prefixes count UTF-8 bytes, not characters', () => {
  const p = track('é', '♪', 0);      // 2 bytes, 3 bytes
  assert.equal(p[4], 2);
  assert.equal(p[4 + 1 + 2], 3);
});

it('TRACK clips long strings on a code-point boundary', () => {
  const p = track('é'.repeat(200), 'x', 0);
  assert.ok(p[4] <= 120, `title len ${p[4]} must be <= 120`);
  assert.equal(p[4] % 2, 0, 'must not split a 2-byte char');
});

it('PROGRESS is u32 position + u8 playing, clamped at zero', () => {
  assert.equal(hex(progress(0x01020304, true)), '0102030401');
  assert.equal(hex(progress(-5, false)), '0000000000');
});

it('LINE is u32 hold + u8 flags + utf8, NULs stripped', () => {
  const p = line('ab', 500, LINE_FLAG.NO_ANIM);
  assert.equal(hex(p.subarray(0, 4)), '000001f4');
  assert.equal(p[4], 1);
  assert.equal(String.fromCharCode(...p.subarray(5)), 'ab');
  assert.equal(hex(line('a\0b', 0, 0)).endsWith('6162'), true);
});

it('CLOCK encodes 255 for unknown battery', () => {
  assert.equal(hex(clock(15, 31, 7, null, false)), '0f1f07ff00');
  assert.equal(hex(clock(0, 0, 0, 82, true)), '0000005201');
});

it('UI packs six bytes and clamps every field', () => {
  const p = ui({
    fontSize: 2, historyLines: 2,
    showBar: true, showTimes: true, showTrack: true, invert: false,
    textAlign: 1, brightness: 10, chunkMs: 2500,
  });
  assert.equal(p.length, 6);
  assert.equal(p[0], 2);
  assert.equal(p[1], 2);
  assert.equal(p[2], UI_FLAG.SHOW_BAR | UI_FLAG.SHOW_TIMES | UI_FLAG.SHOW_TRACK);
  assert.equal(p[3], 1);
  assert.equal(p[4], 10);
  assert.equal(p[5], 25);
});

it('UI clamps out-of-range input instead of emitting junk', () => {
  const p = ui({ fontSize: 9, historyLines: 7, textAlign: 9, brightness: 99, chunkMs: 99999 });
  assert.equal(p[0], 2);
  assert.equal(p[1], 2);
  assert.equal(p[3], 0);
  assert.equal(p[4], 10);
  assert.equal(p[5], 60);
});

it('UI brightness 0 means "restore the user setting"', () => {
  assert.equal(ui({ brightness: 0 })[4], 0);
});

it('HELLO decodes geometry and caps', () => {
  const h = parseHello(new Uint8Array([1, 0x02, 0x58, 0x01, 0x5E, 0x03]));
  assert.deepEqual(h, {
    protocol: 1, width: 600, height: 350, caps: 3,
    canBrightness: true, hasBattery: true,
  });
});

it('HELLO rejects a short payload instead of returning junk', () => {
  assert.equal(parseHello(new Uint8Array([1, 2, 3])), null);
  assert.equal(parseHello(null), null);
});

it('utf8Clip never splits a multi-byte character', () => {
  assert.equal(utf8Clip('日本語', 4).length, 3);
});

it('flag bit values match memotify_hud.c', () => {
  assert.equal(LINE_FLAG.NO_ANIM, 0x01);
  assert.equal(LINE_FLAG.PLACEHOLDER, 0x02);
  assert.equal(UI_FLAG.SHOW_BAR, 0x01);
  assert.equal(UI_FLAG.SHOW_TIMES, 0x02);
  assert.equal(UI_FLAG.SHOW_TRACK, 0x04);
  assert.equal(UI_FLAG.INVERT, 0x08);
  assert.equal(ui({ invert: true })[2], UI_FLAG.INVERT);
});

console.log(`---\npassed: ${pass}  failed: ${process.exitCode ? 'see above' : 0}`);
