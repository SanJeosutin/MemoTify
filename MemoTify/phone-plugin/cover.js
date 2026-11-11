/*
 * Album-cover encoding for the MemoTify HUD.
 *
 * The glasses panel is 600x350 GRAY_4 — 16 grey levels, no colour — and the
 * glasses plugin must not decode JPEG. So the phone downloads Spotify's
 * thumbnail, draws it into a canvas, and ships ready-to-blit bytes in LVGL's
 * INDEXED_4BIT layout: 16 BGRA8888 palette entries then packed 4-bit indexes,
 * even x in the HIGH nibble.
 */
export const COVER_SIZE = 64;
export const COVER_PALETTE_BYTES = 64;      // 16 entries x BGRA8888
export const COVER_FLAG_CLEAR = 0x01;
export const COVER_HEADER_BYTES = 3;        // width, height, flags

/** Exact wire size for a width x height indexed-4bit cover. */
export function coverPayloadBytes(width, height) {
  return COVER_HEADER_BYTES + COVER_PALETTE_BYTES + Math.ceil(width / 2) * height;
}

/** 8-bit grey -> 4-bit palette index. 255 must reach 15, 0 must reach 0. */
export function greyToIndex(grey) {
  const g = grey < 0 ? 0 : grey > 255 ? 255 : grey;
  return (g * 15 + 127) / 255 | 0;
}

/** Rec. 601 luma — the eye is far more sensitive to green than to blue. */
function luma(r, g, b) {
  return (r * 299 + g * 587 + b * 114) / 1000;
}

/** Tell the glasses to hide the cover (nothing playing / art unavailable). */
export function clearCover() {
  return new Uint8Array([0, 0, COVER_FLAG_CLEAR]);
}

/**
 * RGBA pixels (canvas order) -> CH_COVER payload.
 * @param rgba   Uint8Array/Uint8ClampedArray of width*height*4 bytes
 * @param width  1..255
 * @param height 1..255
 */
export function encodeCover(rgba, width, height) {
  if (!Number.isInteger(width) || !Number.isInteger(height) ||
      width < 1 || height < 1 || width > 255 || height > 255) {
    throw new RangeError('cover geometry must be 1..255 per side');
  }
  const rowBytes = Math.ceil(width / 2);
  const out = new Uint8Array(coverPayloadBytes(width, height));
  out[0] = width;
  out[1] = height;
  out[2] = 0;

  // Palette: a 16-step opaque greyscale ramp, BGRA8888 per entry.
  for (let i = 0; i < 16; i++) {
    const v = i * 17;                       // 0, 17, ... 255
    const at = COVER_HEADER_BYTES + i * 4;
    out[at] = v;                            // B
    out[at + 1] = v;                        // G
    out[at + 2] = v;                        // R
    out[at + 3] = 255;                      // A (opaque)
  }

  const pixels = COVER_HEADER_BYTES + COVER_PALETTE_BYTES;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const s = (y * width + x) * 4;
      const idx = greyToIndex(luma(rgba[s], rgba[s + 1], rgba[s + 2]));
      const at = pixels + y * rowBytes + (x >> 1);
      // Even x occupies the high nibble, odd x the low nibble.
      out[at] = (x & 1) ? (out[at] & 0xf0) | idx : (out[at] & 0x0f) | (idx << 4);
    }
  }
  return out;
}

/**
 * Pick the smallest Spotify image at or above COVER_SIZE — downscaling a
 * 64 px thumbnail beats downloading a 640 px cover on a phone connection.
 */
export function pickCoverUrl(images) {
  if (!Array.isArray(images) || !images.length) return null;
  const sorted = [...images]
    .filter((i) => i && i.url)
    .sort((a, b) => (a.width || 0) - (b.width || 0));
  if (!sorted.length) return null;
  return (sorted.find((i) => (i.width || 0) >= COVER_SIZE) || sorted[sorted.length - 1]).url;
}

/**
 * Decode an image URL to something canvas can draw.
 *
 * Prefers fetch -> blob -> createImageBitmap over `new Image()` with
 * crossOrigin='anonymous'. Chrome keys its image cache by CORS mode, so a URL
 * already cached from a plain non-CORS load makes the crossOrigin request fail
 * outright ("cover load failed") even though the CDN sends ACAO:*. The host app
 * may well have loaded the same art without CORS, so that trap is live in
 * production, not just in a test harness. The <img> path stays as a fallback
 * for runtimes without createImageBitmap.
 */
async function decodeImage(url) {
  if (typeof fetch === 'function' && typeof createImageBitmap === 'function') {
    try {
      const resp = await fetch(url, { mode: 'cors' });
      if (resp.ok) return await createImageBitmap(await resp.blob());
    } catch { /* fall through to the <img> path */ }
  }
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('cover load failed'));
    img.src = url;
  });
}

/**
 * Download and encode a cover. Browser-only (needs canvas); returns null on
 * any failure so a missing cover can never break playback display.
 */
export async function fetchCoverPayload(url, size = COVER_SIZE) {
  if (!url || typeof document === 'undefined') return null;
  try {
    const bitmap = await decodeImage(url);
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(bitmap, 0, 0, size, size);
    const { data } = ctx.getImageData(0, 0, size, size);
    if (typeof bitmap.close === 'function') bitmap.close();   // free the decoded bitmap
    return encodeCover(data, size, size);
  } catch {
    return null;
  }
}
