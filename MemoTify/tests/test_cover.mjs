// Pure cover-encoding tests: greyscale pixels -> indexed-4bit GM payload.
// Run: node tests/test_cover.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  COVER_SIZE, COVER_PALETTE_BYTES, coverPayloadBytes,
  encodeCover, clearCover, greyToIndex, fetchCoverPayload,
} from '../phone-plugin/cover.js';

let pass = 0;
const it = (name, fn) => {
  try { fn(); pass++; console.log(`ok   - ${name}`); }
  catch (e) { console.log(`FAIL - ${name}\n       ${e.message}`); process.exitCode = 1; }
};

it('maps 0..255 grey onto 0..15 palette indexes', () => {
  assert.equal(greyToIndex(0), 0);
  assert.equal(greyToIndex(255), 15);
  assert.equal(greyToIndex(128), 8);
  // Must never exceed the 4-bit range for any input.
  for (let g = 0; g <= 255; g++) {
    const i = greyToIndex(g);
    assert.ok(i >= 0 && i <= 15, `grey ${g} -> ${i}`);
  }
});

it('reports the exact payload size for a square cover', () => {
  assert.equal(coverPayloadBytes(64, 64), 3 + 64 + 32 * 64);
  assert.equal(coverPayloadBytes(2, 2), 3 + 64 + 1 * 2);
});

it('stays inside one GM application message', () => {
  assert.ok(coverPayloadBytes(COVER_SIZE, COVER_SIZE) < 81901);
});

it('encodes a header, a 16-entry BGRA palette, then packed indexes', () => {
  // 2x2: white, black / black, white
  const rgba = new Uint8Array([
    255, 255, 255, 255, 0, 0, 0, 255,
    0, 0, 0, 255, 255, 255, 255, 255,
  ]);
  const p = encodeCover(rgba, 2, 2);
  assert.equal(p.length, 3 + 64 + 2);
  assert.equal(p[0], 2);                       // width
  assert.equal(p[1], 2);                       // height
  assert.equal(p[2], 0);                       // flags: not a clear
  // Palette entry 15 must be opaque white BGRA.
  const palette = p.subarray(3, 3 + 64);
  assert.deepEqual([...palette.subarray(15 * 4, 15 * 4 + 4)], [255, 255, 255, 255]);
  assert.deepEqual([...palette.subarray(0, 4)], [0, 0, 0, 255]);
  // Row 0: even pixel in the HIGH nibble, odd pixel in the LOW nibble.
  const pixels = p.subarray(3 + 64);
  assert.equal(pixels[0] >> 4, 15, 'x=0 white -> high nibble');
  assert.equal(pixels[0] & 0x0f, 0, 'x=1 black -> low nibble');
  assert.equal(pixels[1] >> 4, 0);
  assert.equal(pixels[1] & 0x0f, 15);
});

it('derives luminance from RGB rather than taking the red channel', () => {
  // Pure green is bright to the eye; pure blue is dark.
  const green = encodeCover(new Uint8Array([0, 255, 0, 255]), 1, 1);
  const blue = encodeCover(new Uint8Array([0, 0, 255, 255]), 1, 1);
  const gi = green[3 + 64] >> 4;
  const bi = blue[3 + 64] >> 4;
  assert.ok(gi > bi, `green ${gi} must read brighter than blue ${bi}`);
});

it('pads an odd width into whole bytes', () => {
  const rgba = new Uint8Array([255, 255, 255, 255, 0, 0, 0, 255, 255, 255, 255, 255]);
  const p = encodeCover(rgba, 3, 1);
  assert.equal(p.length, 3 + 64 + 2, 'ceil(3/2) = 2 bytes per row');
  const pixels = p.subarray(3 + 64);
  assert.equal(pixels[1] >> 4, 15, 'third pixel lands in the next byte');
  assert.equal(pixels[1] & 0x0f, 0, 'unused nibble is zero');
});

it('clearCover is a 3-byte CLEAR with zero geometry', () => {
  const p = clearCover();
  assert.equal(p.length, 3);
  assert.equal(p[0], 0);
  assert.equal(p[1], 0);
  assert.equal(p[2], 1, 'flags bit0 = CLEAR');
});

it('rejects geometry that does not fit a byte', () => {
  assert.throws(() => encodeCover(new Uint8Array(4), 300, 1));
});

/*
 * Regression: fetchCoverPayload used `new Image()` with crossOrigin='anonymous'.
 * Chrome keys its image cache by CORS mode, so art already cached from a plain
 * non-CORS load made that request fail outright and the cover silently never
 * appeared. It now prefers fetch + createImageBitmap. Verified live in Browser
 * Studio against i.scdn.co; here we assert the source no longer depends on the
 * <img> path alone, and that a missing canvas still degrades to null.
 */
it('prefers fetch + createImageBitmap over a CORS-keyed <img> load', () => {
  const src = readFileSync(
    new URL('../phone-plugin/cover.js', import.meta.url), 'utf8');
  assert.match(src, /createImageBitmap/, 'must use createImageBitmap');
  assert.match(src, /mode: 'cors'/, 'must fetch with explicit CORS mode');
  const decode = src.slice(src.indexOf('async function decodeImage'));
  assert.ok(
    decode.indexOf('createImageBitmap') < decode.indexOf("new Image()"),
    'the bitmap path must be tried BEFORE the <img> fallback',
  );
});

await (async () => {
  const name = 'fetchCoverPayload degrades to null without a DOM';
  try {
    // Node has no `document`, so this exercises the guard rather than canvas.
    const r = await fetchCoverPayload('https://example.invalid/a.jpg');
    assert.equal(r, null);
    pass++; console.log(`ok   - ${name}`);
  } catch (e) {
    console.log(`FAIL - ${name}\n       ${e.message}`); process.exitCode = 1;
  }
})();

console.log(`---\npassed: ${pass}  failed: ${process.exitCode ? 'see above' : 0}`);
