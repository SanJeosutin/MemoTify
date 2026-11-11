// Pure Spotify helpers. No network: fetch is injected. Run: node tests/test_spotify.mjs
import assert from 'node:assert/strict';
import { interpolatedPosition, buildAuthUrl, extractCode, normaliseTrack, nextPollDelay, MIN_POLL_MS, TRACK_END_GRACE_MS } from '../phone-plugin/spotify.js';

let pass = 0;
const it = (name, fn) => {
  try { fn(); pass++; console.log(`ok   - ${name}`); }
  catch (e) { console.log(`FAIL - ${name}\n       ${e.message}`); process.exitCode = 1; }
};

it('interpolates position while playing and freezes when paused', () => {
  const t = { durationMs: 200000, progressMs: 50000, playing: true, fetchedAt: 1000 };
  assert.equal(interpolatedPosition(t, 3000), 52000);
  assert.equal(interpolatedPosition({ ...t, playing: false }, 9999), 50000);
});

it('never interpolates past the track duration', () => {
  const t = { durationMs: 60000, progressMs: 59000, playing: true, fetchedAt: 0 };
  assert.equal(interpolatedPosition(t, 999999), 60000);
});

it('returns 0 for no track', () => {
  assert.equal(interpolatedPosition(null, 123), 0);
});

it('builds a PKCE authorize URL with S256 and no secret', () => {
  const url = new URL(buildAuthUrl('abc123', 'CHALLENGE'));
  assert.equal(url.origin + url.pathname, 'https://accounts.spotify.com/authorize');
  assert.equal(url.searchParams.get('client_id'), 'abc123');
  assert.equal(url.searchParams.get('response_type'), 'code');
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(url.searchParams.get('code_challenge'), 'CHALLENGE');
  assert.equal(url.searchParams.get('redirect_uri'), 'https://example.org/callback');
  assert.match(url.searchParams.get('scope'), /user-read-currently-playing/);
  assert.equal(url.searchParams.get('client_secret'), null);
});

it('extracts the code from a pasted redirect URL or a bare code', () => {
  assert.equal(extractCode('https://example.org/callback?code=AQD123&state=x'), 'AQD123');
  assert.equal(extractCode('  AQD123  '), 'AQD123');
  assert.equal(extractCode(''), null);
});

it('normalises a currently-playing payload, joining artists', () => {
  const t = normaliseTrack({
    is_playing: true, progress_ms: 4200,
    item: {
      id: 'x1', name: 'Splinter', duration_ms: 223511,
      album: { name: 'Hiss' },
      artists: [{ name: 'MYRNE' }, { name: 'salem ilese' }],
    },
  }, 777);
  assert.deepEqual(t, {
    id: 'x1', title: 'Splinter', artist: 'MYRNE, salem ilese', album: 'Hiss',
    durationMs: 223511, progressMs: 4200, playing: true, fetchedAt: 777,
  });
});

it('normaliseTrack returns null when nothing is playing', () => {
  assert.equal(normaliseTrack({ is_playing: false }, 1), null);
  assert.equal(normaliseTrack(null, 1), null);
});

// ---- nextPollDelay: how soon to re-check Spotify for a track change ----

it('polls right after the current track is due to end', () => {
  // 10 s left of a 200 s track -> wake just past the boundary, not in 15 s.
  const t = { durationMs: 200000, progressMs: 190000, playing: true, fetchedAt: 1000 };
  assert.equal(nextPollDelay(t, 1000, 15000), 10000 + TRACK_END_GRACE_MS);
});

it('accounts for elapsed time since the track was fetched', () => {
  const t = { durationMs: 200000, progressMs: 190000, playing: true, fetchedAt: 1000 };
  // 4 s later only 6 s remain.
  assert.equal(nextPollDelay(t, 5000, 15000), 6000 + TRACK_END_GRACE_MS);
});

it('never polls faster than the floor, even past the track end', () => {
  const t = { durationMs: 60000, progressMs: 59999, playing: true, fetchedAt: 0 };
  assert.ok(nextPollDelay(t, 999999, 15000) >= MIN_POLL_MS);
  assert.ok(nextPollDelay(t, 0, 15000) >= MIN_POLL_MS);
});

it('falls back to the idle interval when paused or track-less', () => {
  const t = { durationMs: 200000, progressMs: 1000, playing: false, fetchedAt: 0 };
  assert.equal(nextPollDelay(t, 0, 15000), 15000);
  assert.equal(nextPollDelay(null, 0, 15000), 15000);
});

it('never waits longer than the idle interval mid-track', () => {
  // 150 s remain, but we still check every 15 s so manual skips are caught.
  const t = { durationMs: 200000, progressMs: 50000, playing: true, fetchedAt: 0 };
  assert.equal(nextPollDelay(t, 0, 15000), 15000);
});

it('treats an unknown duration as idle rather than polling in a tight loop', () => {
  const t = { durationMs: 0, progressMs: 0, playing: true, fetchedAt: 0 };
  assert.equal(nextPollDelay(t, 0, 15000), 15000);
});

console.log(`---\npassed: ${pass}  failed: ${process.exitCode ? 'see above' : 0}`);
