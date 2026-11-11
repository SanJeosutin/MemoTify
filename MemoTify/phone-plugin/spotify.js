/*
 * Spotify Web API access for MemoTify.
 * Auth is PKCE with a copy-paste code: a web plugin cannot receive a
 * custom-scheme redirect, so the user approves in a browser, lands on
 * REDIRECT_URI (never actually served) and pastes the URL back.
 * No client secret is ever requested or stored.
 */
export const REDIRECT_URI = 'https://example.org/callback';
export const SCOPES = [
  'user-read-currently-playing',
  'user-read-playback-state',
  'user-modify-playback-state',
].join(' ');

const b64url = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)))
  .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

export function makeVerifier(randomFill = (a) => crypto.getRandomValues(a)) {
  const r = new Uint8Array(32);
  randomFill(r);
  return b64url(r);
}

export async function challengeFor(verifier) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return b64url(digest);
}

export function buildAuthUrl(clientId, challenge) {
  const q = new URLSearchParams({
    client_id: clientId,
    response_type: 'code',
    redirect_uri: REDIRECT_URI,
    code_challenge_method: 'S256',
    code_challenge: challenge,
    scope: SCOPES,
  });
  return `https://accounts.spotify.com/authorize?${q}`;
}

export function extractCode(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return null;
  const m = s.match(/[?&]code=([^&\s]+)/);
  return m ? decodeURIComponent(m[1]) : s;
}

/** Interpolated playback position; the phone polls slowly and fills the gap. */
export function interpolatedPosition(track, nowMs) {
  if (!track) return 0;
  if (!track.playing) return track.progressMs;
  return Math.min(track.durationMs, track.progressMs + (nowMs - track.fetchedAt));
}

/**
 * Polling cadence. Externally-initiated changes (the user pausing in the
 * Spotify app, a headphone button) are only discoverable by polling — the Web
 * API has no push channel — so these intervals ARE the worst-case HUD latency
 * for those actions. Actions routed through this plugin are applied
 * optimistically and never wait for a poll.
 *
 * Budget while playing: 60/1.2 = 50 req/min, bursting ~60/min inside the
 * activity window. /me/player/currently-playing is cheap, but this is the one
 * knob that touches Spotify's quota — raise PLAYING_MS if a 429 ever appears.
 */
export const POLL = Object.freeze({
  /** Inside the activity window: the user is actively fiddling, stay snappy. */
  ACTIVE_MS: 600,
  /** Steady state while playing — the floor on external-action latency. */
  PLAYING_MS: 1200,
  /** Paused: only a resume can happen, and our own resume is optimistic. */
  PAUSED_MS: 5000,
  /** How long after any activity we keep polling at ACTIVE_MS. */
  ACTIVITY_WINDOW_MS: 8000,
  /** Never hammer the API, even if a track reports as already finished. */
  MIN_MS: 600,
  /** Spotify needs a moment to report the *next* track after a boundary. */
  TRACK_END_GRACE_MS: 1200,
});

/* Kept so older callers/tests keep working; POLL is the source of truth. */
export const MIN_POLL_MS = POLL.MIN_MS;
export const TRACK_END_GRACE_MS = POLL.TRACK_END_GRACE_MS;

/** Used when a 429 arrives with no usable Retry-After header. */
export const DEFAULT_RATE_LIMIT_BACKOFF_MS = 5000;

/**
 * How long to wait before re-checking Spotify.
 *
 * Three inputs: whether the user was recently active, whether playback is
 * running, and whether the track is about to end (wake just past the boundary
 * to catch the next song immediately).
 *
 * When the boundary falls inside the interval we were about to wait anyway, we
 * aim at `remaining + TRACK_END_GRACE_MS` instead of the base interval — even
 * when that is marginally later. Spotify needs the grace period to start
 * reporting the *next* track, so polling before it has elapsed just burns a
 * request on the song we already know about.
 *
 * A track whose interpolated position has already reached its duration tells
 * us nothing useful (its position is clamped, and we are past the boundary
 * anyway), so it falls back to the base interval rather than adding a grace
 * period it has already served.
 *
 * @param track           normalised track, or null when nothing is playing
 * @param nowMs           Date.now()
 * @param lastActivityAt  timestamp of the last user action / detected change
 */
export function nextPollDelay(track, nowMs, lastActivityAt = -Infinity) {
  const active = nowMs - lastActivityAt < POLL.ACTIVITY_WINDOW_MS;
  const playing = !!(track && track.playing);
  const base = active ? POLL.ACTIVE_MS : (playing ? POLL.PLAYING_MS : POLL.PAUSED_MS);

  if (playing && track.durationMs) {
    const remaining = track.durationMs - interpolatedPosition(track, nowMs);
    if (remaining > 0 && remaining < base) {
      return Math.max(POLL.MIN_MS, remaining + POLL.TRACK_END_GRACE_MS);
    }
  }
  return base;
}

/** Default allowed disagreement between our clock and the glasses', in ms. */
export const PROGRESS_TOLERANCE_MS = 1500;

/**
 * Should we send a fresh CH_PROGRESS?
 *
 * The glasses run their own clock from the last push, so a steady playing
 * track needs no traffic. But a seek changes position without changing the
 * track id or the play state, and used to go unnoticed entirely — the HUD
 * progress bar stayed wrong until the next song.
 *
 * @param pushed  {trackId, positionMs, playing, atMs} of the last push, or null
 */
export function shouldPushProgress(track, nowMs, pushed, toleranceMs = PROGRESS_TOLERANCE_MS) {
  if (!track) return false;
  if (!pushed || pushed.trackId !== track.id) return true;
  if (pushed.playing !== track.playing) return true;
  const glassesThinks = pushed.positionMs + (pushed.playing ? nowMs - pushed.atMs : 0);
  return Math.abs(interpolatedPosition(track, nowMs) - glassesThinks) > toleranceMs;
}

export function normaliseTrack(payload, nowMs) {
  const item = payload && payload.item;
  if (!item) return null;
  return {
    id: item.id,
    title: item.name,
    artist: (item.artists || []).map((a) => a.name).join(', '),
    album: (item.album && item.album.name) || '',
    albumImages: (item.album && item.album.images) || [],
    durationMs: item.duration_ms || 0,
    progressMs: payload.progress_ms || 0,
    playing: !!payload.is_playing,
    fetchedAt: nowMs,
  };
}

/**
 * Token-holding client. `store` is {get(k), set(k,v)} — in the plugin that is
 * gm.storage, in tests a Map wrapper.
 */
export function createClient({ clientId, store, fetchImpl = fetch }) {
  let accessToken = null;
  let expiresAt = 0;
  let refreshToken = null;

  const save = async (data) => {
    accessToken = data.access_token;
    expiresAt = Date.now() + (Number(data.expires_in) || 3600) * 1000;
    await store.set('sp_access', accessToken);
    await store.set('sp_expires_at', String(expiresAt));
    if (data.refresh_token) {
      refreshToken = data.refresh_token;
      await store.set('sp_refresh', refreshToken);
    }
  };

  const tokenRequest = async (body) => {
    const resp = await fetchImpl('https://accounts.spotify.com/api/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
    });
    if (!resp.ok) {
      throw new Error(`token ${resp.status} ${(await resp.text().catch(() => '')).slice(0, 120)}`);
    }
    return resp.json();
  };

  return {
    get signedIn() { return !!refreshToken; },
    async restore() {
      accessToken = (await store.get('sp_access')) || null;
      expiresAt = Number(await store.get('sp_expires_at')) || 0;
      refreshToken = (await store.get('sp_refresh')) || null;
      return !!refreshToken;
    },
    async exchangeCode(code, verifier) {
      if (!code) throw new Error('No authorization code supplied');
      if (!verifier) throw new Error('Start sign-in again (missing PKCE verifier)');
      await save(await tokenRequest(new URLSearchParams({
        grant_type: 'authorization_code',
        code, redirect_uri: REDIRECT_URI, client_id: clientId, code_verifier: verifier,
      })));
    },
    async refresh() {
      if (!refreshToken) throw new Error('Not signed in');
      await save(await tokenRequest(new URLSearchParams({
        grant_type: 'refresh_token', refresh_token: refreshToken, client_id: clientId,
      })));
    },
    async signOut() {
      accessToken = refreshToken = null;
      expiresAt = 0;
      await store.set('sp_access', '');
      await store.set('sp_refresh', '');
      await store.set('sp_expires_at', '0');
    },
    async api(path, init) {
      // A missing/stale access token is recoverable whenever we still hold a
      // refresh token (e.g. the plugin was closed past expiry) — refresh
      // rather than dead-ending the user on "Not signed in".
      if (!accessToken || Date.now() > expiresAt - 30000) {
        if (!refreshToken) throw new Error('Not signed in');
        await this.refresh();
      }
      const resp = await fetchImpl(`https://api.spotify.com/v1${path}`, {
        ...init,
        headers: { ...(init && init.headers), Authorization: `Bearer ${accessToken}` },
      });
      if (resp.status === 401) { await this.refresh(); return this.api(path, init); }
      if (resp.status === 429) {
        // Carry the server's own budget so the poll loop backs off exactly as
        // asked instead of retrying into a deeper rate limit.
        const header = resp.headers && typeof resp.headers.get === 'function'
          ? resp.headers.get('Retry-After')
          : null;
        const seconds = Number(header);
        const retryAfterMs = Number.isFinite(seconds) && seconds > 0
          ? seconds * 1000
          : DEFAULT_RATE_LIMIT_BACKOFF_MS;
        throw Object.assign(
          new Error(`rate limited, retrying in ${Math.round(retryAfterMs / 1000)}s`),
          { retryAfterMs },
        );
      }
      return resp;
    },
    async currentlyPlaying() {
      const resp = await this.api('/me/player/currently-playing');
      if (resp.status === 204 || resp.status === 404) return null;
      if (!resp.ok) throw new Error(`Spotify ${resp.status}`);
      return normaliseTrack(await resp.json(), Date.now());
    },
    /** @param shouldPlay target state — clearer than passing the old one. */
    async setPlaying(shouldPlay) {
      await this.api(shouldPlay ? '/me/player/play' : '/me/player/pause', { method: 'PUT' });
    },
  };
}
