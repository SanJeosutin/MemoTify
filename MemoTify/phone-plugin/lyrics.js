/* Synced-lyric fetching (lrclib.net) and pure timing helpers. */

/** "mm:ss(.xx)" -> ms. Minutes are multiplied, never string-concatenated. */
export function parseTimeMs(timeStr) {
  if (typeof timeStr !== 'string') return null;
  const m = timeStr.trim().match(/^(\d{1,3}):(\d{1,2}(?:[.:]\d{1,3})?)$/);
  if (!m) return null;
  const minutes = parseInt(m[1], 10);
  const seconds = parseFloat(m[2].replace(':', '.'));
  if (!Number.isFinite(minutes) || !Number.isFinite(seconds)) return null;
  return Math.round(minutes * 60000 + seconds * 1000);
}

/** LRC body -> sorted [{t, text}]. Metadata tags are skipped. */
export function parseLrc(body) {
  const out = [];
  for (const raw of String(body ?? '').split('\n')) {
    const stamps = [...raw.matchAll(/\[(\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?)\]/g)];
    if (!stamps.length) continue;
    const text = raw.slice(stamps[stamps.length - 1].index + stamps[stamps.length - 1][0].length).trim();
    for (const s of stamps) {
      const t = parseTimeMs(s[1]);
      if (t != null) out.push({ t, text });
    }
  }
  out.sort((a, b) => a.t - b.t);
  return out;
}

/** Index of the line active at positionMs; -1 before the first line. */
export function indexAt(lines, positionMs) {
  if (!lines || !lines.length) return -1;
  let lo = 0, hi = lines.length - 1, best = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lines[mid].t <= positionMs) { best = mid; lo = mid + 1; }
    else hi = mid - 1;
  }
  return best;
}

/** How long the line at idx stays on screen, from positionMs. */
export function holdFor(lines, idx, positionMs, durationMs) {
  if (idx < 0 || !lines || idx >= lines.length) return 0;
  const next = idx + 1 < lines.length ? lines[idx + 1].t : (durationMs || 0);
  return Math.max(0, next - positionMs);
}

/** A lyric lookup is best-effort; never let a slow host hold up the HUD. */
export const LYRIC_TIMEOUT_MS = 6000;

/**
 * Fetch synced lyrics for a track. Tries the exact-metadata endpoint first
 * (it respects duration, so covers/live versions don't win), then search.
 * Returns {lines, instrumental, source}. Never throws — a lyric miss must not
 * break playback display.
 */
export async function fetchLyrics({ title, artist, album, durationMs }, fetchImpl = fetch) {
  const attempts = [
    `https://lrclib.net/api/get?${new URLSearchParams({
      track_name: title ?? '', artist_name: artist ?? '',
      ...(album ? { album_name: album } : {}),
      ...(durationMs ? { duration: String(Math.round(durationMs / 1000)) } : {}),
    })}`,
    `https://lrclib.net/api/search?${new URLSearchParams({ q: `${title ?? ''} ${artist ?? ''}`.trim() })}`,
  ];
  for (const url of attempts) {
    let data;
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = setTimeout(() => controller && controller.abort(), LYRIC_TIMEOUT_MS);
    try {
      const resp = await fetchImpl(url, {
        headers: { 'Lrclib-Client': 'MemoTify v0.2.0' },
        ...(controller ? { signal: controller.signal } : {}),
      });
      if (!resp.ok) continue;
      data = await resp.json();
    } catch {
      continue;                     // timeout, abort, offline — all best-effort
    } finally {
      clearTimeout(timer);          // never leave a timer pinning the runtime
    }
    const list = Array.isArray(data) ? data : [data];
    const hit = list.find((d) => d && d.syncedLyrics);
    if (hit) {
      const lines = parseLrc(hit.syncedLyrics);
      if (lines.length) return { lines, instrumental: false, source: url };
    }
    if (list.some((d) => d && d.instrumental)) {
      return { lines: [], instrumental: true, source: url };
    }
  }
  return { lines: [], instrumental: false, source: null };
}
