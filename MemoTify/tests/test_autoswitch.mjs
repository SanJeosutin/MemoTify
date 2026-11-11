// Integration test: an automatic song change is detected and scheduled promptly.
// Drives the REAL spotify.js client + nextPollDelay with a fake fetch — no network,
// no DOM. Run: node tests/test_autoswitch.mjs
import assert from 'node:assert/strict';
import { createClient, nextPollDelay, interpolatedPosition, POLL } from '../phone-plugin/spotify.js';

let pass = 0;
const it = (name, fn) => fn().then(
  () => { pass++; console.log(`ok   - ${name}`); },
  (e) => { console.log(`FAIL - ${name}\n       ${e.message}`); process.exitCode = 1; },
);

const NO_ACTIVITY = -Infinity;

/** Fake store standing in for gm.storage. */
const memStore = (seed = {}) => {
  const m = new Map(Object.entries(seed));
  return { get: async (k) => m.get(k) ?? null, set: async (k, v) => void m.set(k, v) };
};

/** Fake Spotify: serves whichever track the harness currently points at. */
function fakeSpotify(tracks) {
  let idx = 0;
  const fetchImpl = async (url) => {
    if (String(url).includes('/api/token')) {
      return { ok: true, json: async () => ({ access_token: 'at', expires_in: 3600, refresh_token: 'rt' }) };
    }
    const t = tracks[idx];
    if (!t) return { ok: true, status: 204, json: async () => null };
    return {
      ok: true,
      status: 200,
      json: async () => ({
        is_playing: true,
        progress_ms: t.progress_ms,
        item: { id: t.id, name: t.name, duration_ms: t.duration_ms, album: { name: 'A' }, artists: [{ name: t.artist }] },
      }),
    };
  };
  return { fetchImpl, advance: () => { idx++; }, get index() { return idx; } };
}

const TRACKS = [
  { id: 'song-1', name: 'First Song', artist: 'Artist One', duration_ms: 200000, progress_ms: 190000 },
  { id: 'song-2', name: 'Second Song', artist: 'Artist Two', duration_ms: 180000, progress_ms: 500 },
];

await it('detects a new track id and reports the new title/artist/duration', async () => {
  const fake = fakeSpotify(TRACKS);
  const c = createClient({ clientId: 'cid', store: memStore({ sp_refresh: 'rt' }), fetchImpl: fake.fetchImpl });
  await c.restore();

  const first = await c.currentlyPlaying();
  assert.equal(first.id, 'song-1');
  assert.equal(first.title, 'First Song');

  // Spotify rolls over to the next song.
  fake.advance();
  const second = await c.currentlyPlaying();

  // This is exactly the comparison app.js uses to decide "changed".
  const changed = (!second !== !first) || (second && first && second.id !== first.id);
  assert.equal(changed, true, 'track change must be detected');
  assert.equal(second.id, 'song-2');
  assert.equal(second.title, 'Second Song');
  assert.equal(second.artist, 'Artist Two');
  assert.equal(second.durationMs, 180000);
});

await it('uses the steady interval when the boundary is far off', async () => {
  const fake = fakeSpotify(TRACKS);
  const c = createClient({ clientId: 'cid', store: memStore({ sp_refresh: 'rt' }), fetchImpl: fake.fetchImpl });
  await c.restore();
  const t = await c.currentlyPlaying();          // 10 s remaining
  // 10 s is now FURTHER away than the steady playing interval, so the
  // scheduler correctly picks the sooner of the two.
  assert.equal(nextPollDelay(t, t.fetchedAt, NO_ACTIVITY), POLL.PLAYING_MS);
});

await it('a fresh track uses the steady playing interval (no busy loop)', async () => {
  const fake = fakeSpotify(TRACKS);
  fake.advance();                                 // start on song-2, 179.5 s left
  const c = createClient({ clientId: 'cid', store: memStore({ sp_refresh: 'rt' }), fetchImpl: fake.fetchImpl });
  await c.restore();
  const t = await c.currentlyPlaying();
  assert.equal(nextPollDelay(t, t.fetchedAt, NO_ACTIVITY), POLL.PLAYING_MS);
});

await it('simulated playthrough switches song within ~2s of the boundary', async () => {
  const fake = fakeSpotify(TRACKS);
  const c = createClient({ clientId: 'cid', store: memStore({ sp_refresh: 'rt' }), fetchImpl: fake.fetchImpl });
  await c.restore();

  let now = 0;
  let current = await c.currentlyPlaying();
  current.fetchedAt = now;
  const firstId = current.id;

  // Walk the scheduler forward exactly as app.js does, advancing a virtual clock.
  let switchedAt = null;
  for (let step = 0; step < 60 && switchedAt === null; step++) {
    const delay = nextPollDelay(current, now, NO_ACTIVITY);
    now += delay;
    // The real service rolls over once the track is past its end.
    if (interpolatedPosition(current, now) >= current.durationMs) fake.advance();
    const next = await c.currentlyPlaying();
    next.fetchedAt = now;
    // The fixture always replays its initial progress_ms. The real service
    // reports the elapsed position, so advance it with the virtual clock —
    // otherwise short poll intervals could never reach the boundary at all.
    if (next.id === current.id) next.progressMs = interpolatedPosition(current, now);
    if (next.id !== firstId) switchedAt = now;
    current = next;
  }

  assert.notEqual(switchedAt, null, 'must switch song');
  assert.ok(switchedAt <= 10000 + POLL.TRACK_END_GRACE_MS + POLL.MIN_MS,
    `switched too late: ${switchedAt}ms`);
  assert.equal(current.id, 'song-2');
  console.log(`       (switched at ${switchedAt}ms)`);
});

console.log(`---\npassed: ${pass}  failed: ${process.exitCode ? 'see above' : 0}`);
