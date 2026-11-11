/*
 * MemoTify phone plugin — owns Spotify auth, playback polling, the lyric clock
 * and every HUD setting, and pushes bytes to the memotify_hud glasses plugin.
 *
 * Handshake rule that must not be "simplified": the glasses plugin re-sends
 * HELLO roughly every second until it has a track, and again on every
 * connection event. We therefore resend full state on EVERY hello that arrives
 * while we have not confirmed delivery, never on a rising edge of a flag, and
 * run a capped watchdog so a dropped message self-heals.
 */
import { createGMPlugin } from './vendor/gm-plugin-web-sdk.esm.js';
import { CH, LINE_FLAG, ping, track, progress, line, clock, ui, parseHello } from './memotify-codec.js';
import { fetchLyrics, indexAt, holdFor } from './lyrics.js';
import {
  REDIRECT_URI, createClient, buildAuthUrl, challengeFor, makeVerifier,
  extractCode, interpolatedPosition, nextPollDelay,
} from './spotify.js';

const POLL_MS = 15000;      // idle Spotify poll; shortens near a track boundary
const TICK_MS = 250;        // lyric clock
const CLOCK_MS = 30000;     // wall clock / battery push
const WATCHDOG_MS = 5000;
const WATCHDOG_MAX = 6;

const gm = createGMPlugin();
const $ = (id) => document.getElementById(id);

const DEFAULTS = {
  clientId: '', offsetMs: -250, chunkMs: 2500,
  fontSize: 1, historyLines: 2, textAlign: 0,
  showTrack: true, showBar: true, showTimes: true, invert: false, brightness: 0,
};
let cfg = { ...DEFAULTS };
let spotify = null;
let verifier = null;
let current = null;         // normalised track
let lyrics = [];
let lyricsForId = null;
let lastIdx = Number.MIN_SAFE_INTEGER;
let hudPresent = false;
let trackDelivered = false;
let watchdogTries = 0;

const store = {
  get: async (k) => { try { return (await gm.storage.get(k)).value ?? null; } catch { return null; } },
  set: async (k, v) => { try { await gm.storage.set(k, String(v)); } catch { /* best effort */ } },
};

/** Send one channel message. The glasses may be absent — never reject. */
const send = (channel, bytes) => gm.plugin.sendMessage(channel, bytes).catch(() => {});

const setState = (text, isError = false) => {
  $('state').textContent = text;
  $('state').style.color = isError ? 'var(--err)' : '';
};

/**
 * The Host exposes only two fonts, so "Large" earns its name by also giving the
 * lyric the full screen: it forces the history off on the glasses side.
 */
const effectiveHistory = () => (cfg.fontSize === 2 ? 0 : cfg.historyLines);
const wireCfg = () => ({ ...cfg, historyLines: effectiveHistory() });

// ── HUD pushes ────────────────────────────────────────────────────────────
const pushUi = () => send(CH.UI, ui(wireCfg()));

const pushClock = () => {
  const d = new Date();
  return send(CH.CLOCK, clock(d.getHours(), d.getMinutes(), d.getSeconds(), null, false));
};

const pushTrack = () => {
  if (current) {
    send(CH.TRACK, track(current.title, current.artist, current.durationMs));
    send(CH.PROGRESS, progress(interpolatedPosition(current, Date.now()), current.playing));
  } else {
    send(CH.TRACK, track('MemoTify', 'Nothing playing', 0));
  }
  trackDelivered = true;
  lastIdx = Number.MIN_SAFE_INTEGER;   // force the next tick to resend the line
};

/** Everything the glasses need to render from scratch. */
const resendAll = () => { pushUi(); pushClock(); pushTrack(); };

// ── playback poll ─────────────────────────────────────────────────────────
/** In-flight poll, so a concurrent caller joins it instead of being dropped. */
let inFlight = null;

function poll() {
  if (!spotify || !spotify.signedIn) return Promise.resolve();
  if (inFlight) return inFlight;
  inFlight = pollOnce().finally(() => { inFlight = null; });
  return inFlight;
}

async function pollOnce() {
  try {
    const t = await spotify.currentlyPlaying();
    const changed = (!t !== !current) || (t && current && t.id !== current.id);
    const wasPlaying = current && current.playing;
    current = t;
    if (!t) {
      setState('nothing playing');
      if (changed) { lyrics = []; lyricsForId = null; pushTrack(); }
    } else {
      setState(`${t.playing ? '▶' : '⏸'} ${t.artist} — ${t.title}`);
      if (changed) {
        lyrics = [];
        lyricsForId = t.id;
        // Push the new title/artist/duration first so the HUD switches songs
        // the instant we notice, instead of waiting on the lyric fetch.
        pushTrack();
        send(CH.LINE, line('Loading lyrics…', 0, LINE_FLAG.NO_ANIM | LINE_FLAG.PLACEHOLDER));
        const r = await fetchLyrics(t);
        if (lyricsForId === t.id) {
          lyrics = r.lines;
          lastIdx = Number.MIN_SAFE_INTEGER;
          $('lyr-pill').textContent = r.instrumental ? 'lyrics: instrumental'
            : lyrics.length ? `lyrics: ${lyrics.length} lines` : 'lyrics: none found';
          $('lyr-pill').className = `pill${lyrics.length ? ' on' : ''}`;
          if (!lyrics.length) {
            send(CH.LINE, line(r.instrumental ? '♪' : 'No synced lyrics', 0,
              LINE_FLAG.NO_ANIM | LINE_FLAG.PLACEHOLDER));
          }
        }
      } else if (t.playing !== wasPlaying) {
        send(CH.PROGRESS, progress(interpolatedPosition(t, Date.now()), t.playing));
      }
    }
  } catch (err) {
    setState(`error: ${err.message}`, true);
  }
}

/**
 * Self-rescheduling poll loop. A fixed 15 s interval meant an automatic song
 * change could take up to 15 s to reach the glasses; instead we re-arm after
 * every poll, waking just past the current track's end so the next song is
 * picked up within ~1-2 s.
 */
let pollTimer = null;

function schedulePoll(delayMs) {
  if (pollTimer) clearTimeout(pollTimer);
  pollTimer = setTimeout(pollLoop, delayMs);
}

async function pollLoop() {
  await poll();
  schedulePoll(nextPollDelay(current, Date.now(), POLL_MS));
}

/** Manual trigger (Refresh, play/pause, sign-in) that keeps the loop aligned. */
const pollNow = () => { schedulePoll(0); };

// ── lyric clock ───────────────────────────────────────────────────────────
function tick() {
  if (!current || !lyrics.length) return;
  const pos = interpolatedPosition(current, Date.now()) + cfg.offsetMs;
  const idx = indexAt(lyrics, pos);
  if (idx === lastIdx) return;
  const jump = lastIdx === Number.MIN_SAFE_INTEGER || idx < lastIdx || idx > lastIdx + 1;
  lastIdx = idx;
  let text = '♪';
  let flags = jump ? LINE_FLAG.NO_ANIM : 0;
  let hold = 0;
  if (idx < 0) {
    flags |= LINE_FLAG.PLACEHOLDER;
  } else {
    text = lyrics[idx].text || '♪';
    if (!lyrics[idx].text) flags |= LINE_FLAG.PLACEHOLDER;
    hold = holdFor(lyrics, idx, pos, current.durationMs);
  }
  send(CH.LINE, line(text, hold, flags));
  $('line').textContent = idx < 0 ? '♪' : `${text}  (${idx + 1}/${lyrics.length})`;
}

// ── settings persistence + UI wiring ──────────────────────────────────────
const SAVE_KEYS = Object.keys(DEFAULTS);

async function loadCfg() {
  for (const k of SAVE_KEYS) {
    const raw = await store.get(`cfg_${k}`);
    if (raw === null || raw === '') continue;
    cfg[k] = typeof DEFAULTS[k] === 'boolean' ? raw === 'true'
      : typeof DEFAULTS[k] === 'number' ? Number(raw) : raw;
  }
}

const saveCfg = (k) => store.set(`cfg_${k}`, cfg[k]);

function paint() {
  $('redirect-uri').textContent = REDIRECT_URI;
  $('client-id').value = cfg.clientId;
  $('offset').value = cfg.offsetMs;
  $('offset-out').textContent = `${(cfg.offsetMs / 1000).toFixed(1)} s`;
  $('chunk').value = cfg.chunkMs;
  $('chunk-out').textContent = `${(cfg.chunkMs / 1000).toFixed(1)} s`;
  $('font').value = String(cfg.fontSize);
  $('history').value = String(cfg.historyLines);
  $('history').disabled = cfg.fontSize === 2;
  $('align').value = String(cfg.textAlign);
  $('show-track').checked = cfg.showTrack;
  $('show-bar').checked = cfg.showBar;
  $('show-times').checked = cfg.showTimes;
  $('invert').checked = cfg.invert;
  $('brightness').value = cfg.brightness;
  $('brightness-out').textContent = cfg.brightness === 0 ? 'auto' : String(cfg.brightness);
  const signed = !!(spotify && spotify.signedIn);
  $('signed-in').hidden = !signed;
  $('signed-out').hidden = signed;
}

/** One handler for every appearance control: mutate cfg, persist, repaint, push. */
function bindSetting(id, key, read) {
  $(id).addEventListener('input', () => {
    cfg[key] = read($(id));
    saveCfg(key);
    paint();
    pushUi();
  });
}

function wireUi() {
  $('offset').addEventListener('input', () => {
    cfg.offsetMs = Number($('offset').value);
    saveCfg('offsetMs');
    lastIdx = Number.MIN_SAFE_INTEGER;   // re-emit the line with new timing
    paint();
  });
  bindSetting('chunk', 'chunkMs', (el) => Number(el.value));
  bindSetting('font', 'fontSize', (el) => Number(el.value));
  bindSetting('history', 'historyLines', (el) => Number(el.value));
  bindSetting('align', 'textAlign', (el) => Number(el.value));
  bindSetting('show-track', 'showTrack', (el) => el.checked);
  bindSetting('show-bar', 'showBar', (el) => el.checked);
  bindSetting('show-times', 'showTimes', (el) => el.checked);
  bindSetting('invert', 'invert', (el) => el.checked);
  bindSetting('brightness', 'brightness', (el) => Number(el.value));

  $('test').addEventListener('click', () => {
    pushUi();
    send(CH.TRACK, track('MemoTify test', 'If you can read this, the link works', 200000));
    send(CH.PROGRESS, progress(80000, true));
    pushClock();
    send(CH.LINE, line('Sing along — the HUD is alive', 4000, 0));
  });
  $('toggle').addEventListener('click', async () => {
    if (!current || !spotify) return;
    try { await spotify.togglePlayPause(current.playing); pollNow(); }
    catch (e) { setState(`error: ${e.message}`, true); }
  });
  $('refresh').addEventListener('click', () => pollNow());

  $('client-id').addEventListener('change', () => {
    cfg.clientId = $('client-id').value.trim();
    saveCfg('clientId');
  });

  $('start-auth').addEventListener('click', async () => {
    const err = $('auth-err');
    err.hidden = true;
    cfg.clientId = $('client-id').value.trim();
    await saveCfg('clientId');
    if (!cfg.clientId) { err.textContent = 'Enter your Spotify Client ID first.'; err.hidden = false; return; }
    verifier = makeVerifier();
    await store.set('sp_verifier', verifier);
    $('auth-url').textContent = buildAuthUrl(cfg.clientId, await challengeFor(verifier));
    $('auth-step').hidden = false;
  });

  $('submit-code').addEventListener('click', async () => {
    const err = $('auth-err');
    err.hidden = true;
    try {
      spotify = createClient({ clientId: cfg.clientId, store });
      await spotify.exchangeCode(extractCode($('code').value), verifier || await store.get('sp_verifier'));
      verifier = null;
      $('auth-step').hidden = true;
      $('code').value = '';
      paint();
      pollNow();
    } catch (e) {
      err.textContent = `Sign-in failed: ${e.message}`;
      err.hidden = false;
    }
  });

  $('sign-out').addEventListener('click', async () => {
    if (spotify) await spotify.signOut();
    paint();
    setState('signed out');
  });
}

// ── boot ──────────────────────────────────────────────────────────────────
(async function main() {
  await gm.ready();
  await loadCfg();
  spotify = createClient({ clientId: cfg.clientId, store });
  await spotify.restore();
  wireUi();
  paint();

  gm.plugin.onMessage(({ channel, data }) => {
    if (channel !== CH.HELLO) return;
    const hello = parseHello(data);
    if (!hello) return;
    hudPresent = true;
    watchdogTries = 0;
    $('hud-pill').textContent = `HUD: ${hello.width}×${hello.height}`;
    $('hud-pill').className = 'pill on';
    // Idempotent: the plugin re-HELLOs until it has state. Resend whenever it
    // still lacks a track — never gate this on a rising edge.
    if (!trackDelivered) resendAll();
  });

  try {
    // The vendored SDK signature is subscribeEvents(types) — the array itself.
    await gm.device.subscribeEvents(['button', 'connection']);
    gm.device.onConnection(({ connected }) => {
      if (!connected) { hudPresent = false; trackDelivered = false; return; }
      watchdogTries = 0;
      send(CH.PING, ping());
    });
    gm.device.onButton(({ action }) => {
      if (action === 'double' && current && spotify) spotify.togglePlayPause(current.playing).then(pollNow, () => {});
    });
  } catch { /* device events are optional */ }

  send(CH.PING, ping());

  if (spotify.signedIn) {
    pollNow();                 // self-reschedules; tightens near a track boundary
    setInterval(tick, TICK_MS);
    setInterval(() => { if (hudPresent) pushClock(); }, CLOCK_MS);
    setInterval(() => {
      if (hudPresent && !trackDelivered && watchdogTries < WATCHDOG_MAX) { watchdogTries++; resendAll(); }
    }, WATCHDOG_MS);
  } else {
    setState(cfg.clientId ? 'sign in to Spotify' : 'enter your Spotify Client ID');
  }
})();
