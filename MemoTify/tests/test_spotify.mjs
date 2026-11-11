// Pure Spotify helpers. No network: fetch is injected. Run: node tests/test_spotify.mjs
import assert from 'node:assert/strict';
import { pickCoverUrl } from '../phone-plugin/cover.js';
import {
  interpolatedPosition, buildAuthUrl, extractCode, normaliseTrack,
  nextPollDelay, shouldPushProgress, POLL, MIN_POLL_MS, TRACK_END_GRACE_MS,
} from '../phone-plugin/spotify.js';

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
      album: { name: 'Hiss', images: [{ url: 'u64', width: 64 }, { url: 'u640', width: 640 }] },
      artists: [{ name: 'MYRNE' }, { name: 'salem ilese' }],
    },
  }, 777);
  assert.deepEqual(t, {
    id: 'x1', title: 'Splinter', artist: 'MYRNE, salem ilese', album: 'Hiss',
    albumImages: [{ url: 'u64', width: 64 }, { url: 'u640', width: 640 }],
    durationMs: 223511, progressMs: 4200, playing: true, fetchedAt: 777,
  });
});

it('normaliseTrack tolerates a track with no album images', () => {
  const t = normaliseTrack({
    is_playing: true, progress_ms: 0,
    item: { id: 'x2', name: 'N', duration_ms: 1, artists: [] },
  }, 1);
  assert.deepEqual(t.albumImages, [], 'must be an empty array, never undefined');
  assert.equal(pickCoverUrl(t.albumImages), null);
});

it('picks the smallest album image at or above the cover size', () => {
  assert.equal(pickCoverUrl([
    { url: 'small', width: 32 }, { url: 'just-right', width: 64 }, { url: 'huge', width: 640 },
  ]), 'just-right');
  assert.equal(pickCoverUrl([{ url: 'only-tiny', width: 32 }]), 'only-tiny');
  assert.equal(pickCoverUrl([]), null);
  assert.equal(pickCoverUrl(undefined), null);
});

it('normaliseTrack returns null when nothing is playing', () => {
  assert.equal(normaliseTrack({ is_playing: false }, 1), null);
  assert.equal(normaliseTrack(null, 1), null);
});

// ---- nextPollDelay: activity-aware adaptive polling ----

const T_PLAYING = { durationMs: 200000, progressMs: 50000, playing: true, fetchedAt: 0 };
const T_PAUSED = { ...T_PLAYING, playing: false };
const NO_ACTIVITY = -Infinity;

it('polls very fast inside the activity window', () => {
  assert.equal(nextPollDelay(T_PLAYING, 1000, 1000), POLL.ACTIVE_MS);
  assert.equal(nextPollDelay(T_PAUSED, 1000, 1000), POLL.ACTIVE_MS);
});

it('settles to the playing interval once the activity window lapses', () => {
  const after = POLL.ACTIVITY_WINDOW_MS + 1;
  assert.equal(nextPollDelay(T_PLAYING, after, 0), POLL.PLAYING_MS);
});

it('polls more slowly while paused than while playing', () => {
  const after = POLL.ACTIVITY_WINDOW_MS + 1;
  assert.equal(nextPollDelay(T_PAUSED, after, 0), POLL.PAUSED_MS);
  assert.ok(POLL.PAUSED_MS > POLL.PLAYING_MS, 'paused must be lazier than playing');
});

it('keeps external-action latency feeling instant', () => {
  // The user-visible contract: a pause/skip made elsewhere shows up fast.
  assert.ok(POLL.PLAYING_MS <= 1500, 'steady playing poll must be <= 1.5 s');
  assert.ok(POLL.ACTIVE_MS <= 750, 'active-window poll must be <= 0.75 s');
});

it('predicts the track boundary when it lands sooner than the base interval', () => {
  const t = { durationMs: 200000, progressMs: 199500, playing: true, fetchedAt: 0 };
  // 0.5 s remain + grace = 1.7 s, still beaten by the floor? no: grace dominates.
  assert.equal(nextPollDelay(t, 0, NO_ACTIVITY), 500 + POLL.TRACK_END_GRACE_MS);
});

it('uses the base interval when the boundary is far away', () => {
  const after = POLL.ACTIVITY_WINDOW_MS + 1;
  assert.equal(nextPollDelay(T_PLAYING, after, 0), POLL.PLAYING_MS);
});

it('never polls faster than the floor, even past the track end', () => {
  const t = { durationMs: 60000, progressMs: 59999, playing: true, fetchedAt: 0 };
  assert.ok(nextPollDelay(t, 999999, NO_ACTIVITY) >= POLL.MIN_MS);
});

it('treats an unknown duration as a plain interval, not a tight loop', () => {
  const t = { durationMs: 0, progressMs: 0, playing: true, fetchedAt: 0 };
  assert.equal(nextPollDelay(t, POLL.ACTIVITY_WINDOW_MS + 1, 0), POLL.PLAYING_MS);
});

it('handles a null track without throwing', () => {
  assert.equal(nextPollDelay(null, POLL.ACTIVITY_WINDOW_MS + 1, 0), POLL.PAUSED_MS);
});

it('keeps the legacy constant aliases in sync with POLL', () => {
  assert.equal(MIN_POLL_MS, POLL.MIN_MS);
  assert.equal(TRACK_END_GRACE_MS, POLL.TRACK_END_GRACE_MS);
});

// ---- shouldPushProgress: detect seeks and state flips worth telling the HUD ----

const pushed = (over = {}) => ({
  trackId: 'song-1', positionMs: 50000, playing: true, atMs: 0, ...over,
});

it('pushes when the glasses have never been told anything', () => {
  assert.equal(shouldPushProgress({ ...T_PLAYING, id: 'song-1' }, 0, null), true);
});

it('pushes when the play state flipped', () => {
  assert.equal(shouldPushProgress({ ...T_PLAYING, id: 'song-1', playing: false }, 0, pushed()), true);
});

it('pushes when the user seeked beyond the tolerance', () => {
  const t = { ...T_PLAYING, id: 'song-1', progressMs: 120000, fetchedAt: 0 };
  assert.equal(shouldPushProgress(t, 0, pushed()), true);
});

it('stays quiet when the glasses clock already agrees', () => {
  // 8 s later both sides advanced by 8 s.
  assert.equal(shouldPushProgress({ ...T_PLAYING, id: 'song-1' }, 8000, pushed()), false);
});

it('pushes when the track changed under us', () => {
  assert.equal(shouldPushProgress({ ...T_PLAYING, id: 'song-2' }, 0, pushed()), true);
});

it('does not push for a null track', () => {
  assert.equal(shouldPushProgress(null, 0, pushed()), false);
});

console.log(`---\npassed: ${pass}  failed: ${process.exitCode ? 'see above' : 0}`);