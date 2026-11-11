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

/** Never hammer the Web API, even if a track reports as already finished. */
export const MIN_POLL_MS = 1000;
/** Spotify needs a moment to report the *next* track after a boundary. */
export const TRACK_END_GRACE_MS = 1200;

/**
 * How long to wait before re-checking Spotify.
 *
 * A fixed interval makes an automatic track change take up to `idleMs` to
 * appear on the glasses. Since we know the duration and position, we can wake
 * up just after the current track is due to end and pick the new song up
 * almost immediately. Mid-track we still fall back to `idleMs` so a manual
 * skip, pause or device switch is caught too.
 */
export function nextPollDelay(track, nowMs, idleMs) {
  if (!track || !track.playing || !track.durationMs) return idleMs;
  const remaining = track.durationMs - interpolatedPosition(track, nowMs);
  if (remaining + TRACK_END_GRACE_MS >= idleMs) return idleMs;
  return Math.max(MIN_POLL_MS, remaining + TRACK_END_GRACE_MS);
}

export function normaliseTrack(payload, nowMs) {
  const item = payload && payload.item;
  if (!item) return null;
  return {
    id: item.id,
    title: item.name,
    artist: (item.artists || []).map((a) => a.name).join(', '),
    album: (item.album && item.album.name) || '',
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
      return resp;
    },
    async currentlyPlaying() {
      const resp = await this.api('/me/player/currently-playing');
      if (resp.status === 204 || resp.status === 404) return null;
      if (!resp.ok) throw new Error(`Spotify ${resp.status}`);
      return normaliseTrack(await resp.json(), Date.now());
    },
    async togglePlayPause(playing) {
      await this.api(playing ? '/me/player/pause' : '/me/player/play', { method: 'PUT' });
    },
  };
}
