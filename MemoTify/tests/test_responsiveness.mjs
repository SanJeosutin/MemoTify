// A slow lyric fetch must not delay playback detection, and a 429 must yield
// a bounded backoff. Pure + injected fetch; no DOM, no network.
// Run: node tests/test_responsiveness.mjs
import assert from 'node:assert/strict';
import { createClient, nextPollDelay, POLL } from '../phone-plugin/spotify.js';
import { fetchLyrics, LYRIC_TIMEOUT_MS } from '../phone-plugin/lyrics.js';

let pass = 0;
const it = (name, fn) => fn().then(
  () => { pass++; console.log(`ok   - ${name}`); },
  (e) => { console.log(`FAIL - ${name}\n       ${e.message}`); process.exitCode = 1; },
);

const memStore = (seed = {}) => {
  const m = new Map(Object.entries(seed));
  return { get: async (k) => m.get(k) ?? null, set: async (k, v) => void m.set(k, v) };
};

const rateLimited = (retryAfter) => async (url) => {
  if (String(url).includes('/api/token')) {
    return { ok: true, json: async () => ({ access_token: 'at', expires_in: 3600 }) };
  }
  return {
    ok: false,
    status: 429,
    headers: { get: (h) => (h.toLowerCase() === 'retry-after' ? retryAfter : null) },
    text: async () => '',
    json: async () => ({}),
  };
};

await it('a hanging lyrics host aborts instead of blocking forever', async () => {
  let aborted = false;
  const hangingFetch = (url, init) => new Promise((_res, rej) => {
    init?.signal?.addEventListener('abort', () => { aborted = true; rej(new Error('aborted')); });
  });
  const started = Date.now();
  const r = await fetchLyrics({ title: 'T', artist: 'A', durationMs: 1000 }, hangingFetch);
  const elapsed = Date.now() - started;

  assert.equal(aborted, true, 'must abort the request, not leak it');
  assert.deepEqual(r.lines, [], 'a timeout must degrade to no lyrics');
  assert.equal(r.source, null);
  assert.ok(elapsed < LYRIC_TIMEOUT_MS * 2 + 2000, `took ${elapsed}ms`);
});

await it('a lyrics failure never throws into the caller', async () => {
  const r = await fetchLyrics({ title: 'T', artist: 'A' }, () => Promise.reject(new Error('down')));
  assert.deepEqual(r, { lines: [], instrumental: false, source: null });
});

await it('surfaces a 429 as a bounded retry hint, not a bare error', async () => {
  const c = createClient({ clientId: 'c', store: memStore({ sp_refresh: 'rt' }), fetchImpl: rateLimited('7') });
  await c.restore();
  await assert.rejects(() => c.currentlyPlaying(), (err) => {
    assert.equal(err.retryAfterMs, 7000, 'must carry the Retry-After budget');
    return true;
  });
});

await it('defaults the 429 backoff when Retry-After is absent', async () => {
  const c = createClient({ clientId: 'c', store: memStore({ sp_refresh: 'rt' }), fetchImpl: rateLimited(null) });
  await c.restore();
  await assert.rejects(() => c.currentlyPlaying(), (err) => {
    assert.ok(err.retryAfterMs >= 1000, 'must still back off');
    return true;
  });
});

await it('a user action makes the next poll fast regardless of play state', async () => {
  const now = 10_000;
  const paused = { id: 'x', durationMs: 200000, progressMs: 10, playing: false, fetchedAt: now };
  assert.equal(nextPollDelay(paused, now, now), POLL.ACTIVE_MS);
});

console.log(`---\npassed: ${pass}  failed: ${process.exitCode ? 'see above' : 0}`);
