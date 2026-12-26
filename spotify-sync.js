/* Clientseitige Spotify OAuth 2.0 PKCE-Authentifizierung & Rate-Limit-sicheres Smart-Polling */

export const LS_SPOTIFY_CLIENT_ID = 'vc_spotify_client_id';
export const LS_SPOTIFY_TOKENS = 'vc_spotify_tokens';
export const LS_SPOTIFY_OFFSET_MS = 'vc_spotify_offset_ms';
export const LS_SPOTIFY_PKCE_VERIFIER = 'vc_spotify_pkce_verifier';
export const LS_SPOTIFY_PKCE_STATE = 'vc_spotify_pkce_state';

export const SPOTIFY_SCOPES = 'user-read-currently-playing user-read-playback-state';
export const DEFAULT_POLL_INTERVAL_MS = 4500;
export const DRIFT_JUMP_THRESHOLD_MS = 600;

function lsGet(key) {
  try {
    return typeof localStorage !== 'undefined' ? localStorage.getItem(key) : null;
  } catch {
    return null;
  }
}

function lsSet(key, value) {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(key, String(value));
    }
  } catch {
    // Ignorieren, falls localStorage blockiert ist
  }
}

function lsRemove(key) {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem(key);
    }
  } catch {
    // Ignorieren
  }
}

// ─── Einstellungen & Redirect-URI (strikt unter vc_*) ─────────────────────────

export function getSpotifyRedirectUri() {
  if (typeof window === 'undefined' || !window.location) return '';
  return `${window.location.origin}${window.location.pathname}`;
}

export function getSpotifyClientId() {
  return (lsGet(LS_SPOTIFY_CLIENT_ID) || '').trim();
}

export function saveSpotifyClientId(clientId) {
  const clean = String(clientId || '').trim();
  if (clean) {
    lsSet(LS_SPOTIFY_CLIENT_ID, clean);
  } else {
    lsRemove(LS_SPOTIFY_CLIENT_ID);
  }
  return clean;
}

// Im Speicher gehalten, da beide Werte mehrmals pro Bild gebraucht werden (null = neu einlesen)
let offsetCache = null;
let connectedCache = null;

export function getSpotifyOffsetMs() {
  if (offsetCache === null) {
    const raw = Number(lsGet(LS_SPOTIFY_OFFSET_MS));
    offsetCache = Number.isFinite(raw)
      ? Math.max(-1500, Math.min(1500, Math.round(raw / 50) * 50))
      : 0;
  }
  return offsetCache;
}

export function saveSpotifyOffsetMs(ms) {
  const num = Number(ms);
  const clamped = Number.isFinite(num)
    ? Math.max(-1500, Math.min(1500, Math.round(num / 50) * 50))
    : 0;
  lsSet(LS_SPOTIFY_OFFSET_MS, String(clamped));
  offsetCache = null;
  return clamped;
}

export function getSpotifyTokens() {
  const raw = lsGet(LS_SPOTIFY_TOKENS);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    if (!parsed.accessToken && !parsed.refreshToken) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function saveSpotifyTokens(tokens) {
  connectedCache = null;
  if (!tokens || typeof tokens !== 'object') {
    lsRemove(LS_SPOTIFY_TOKENS);
    return null;
  }
  const clean = {
    accessToken: String(tokens.accessToken || ''),
    refreshToken: String(tokens.refreshToken || ''),
    expiresAt: Number(tokens.expiresAt) || 0,
    scope: String(tokens.scope || SPOTIFY_SCOPES)
  };
  lsSet(LS_SPOTIFY_TOKENS, JSON.stringify(clean));
  return clean;
}

export function clearSpotifyTokens() {
  connectedCache = null;
  lsRemove(LS_SPOTIFY_TOKENS);
  lsRemove(LS_SPOTIFY_PKCE_VERIFIER);
  lsRemove(LS_SPOTIFY_PKCE_STATE);
}

export function isSpotifyConnected() {
  if (connectedCache === null) connectedCache = getSpotifyTokens() !== null;
  return connectedCache;
}

export function disconnectSpotify() {
  clearSpotifyTokens();
}

// ─── OAuth 2.0 PKCE-Kryptografie & Redirect-Flow ──────────────────────────────

export function base64UrlEncode(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function generateCodeVerifier(length = 64) {
  const charset = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~';
  const bytes = new Uint8Array(length);
  globalThis.crypto.getRandomValues(bytes);
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    out += charset[bytes[i] % charset.length];
  }
  return out;
}

export async function generateCodeChallenge(verifier) {
  const encoder = new TextEncoder();
  const data = encoder.encode(String(verifier || ''));
  const digest = await globalThis.crypto.subtle.digest('SHA-256', data);
  return base64UrlEncode(new Uint8Array(digest));
}

export function buildSpotifyAuthUrl({ clientId, redirectUri, codeChallenge, state }) {
  const params = new URLSearchParams({
    client_id: String(clientId || '').trim(),
    response_type: 'code',
    redirect_uri: String(redirectUri || ''),
    scope: SPOTIFY_SCOPES,
    code_challenge_method: 'S256',
    code_challenge: String(codeChallenge || ''),
    state: String(state || '')
  });
  return `https://accounts.spotify.com/authorize?${params.toString()}`;
}

export async function startSpotifyLogin(clientIdInput) {
  const clientId = saveSpotifyClientId(clientIdInput ?? getSpotifyClientId());
  if (!clientId) {
    throw new Error('Bitte trage zuerst deine Spotify Client ID ein.');
  }

  const redirectUri = getSpotifyRedirectUri();
  const verifier = generateCodeVerifier(64);
  const challenge = await generateCodeChallenge(verifier);
  const state = generateCodeVerifier(24);

  lsSet(LS_SPOTIFY_PKCE_VERIFIER, verifier);
  lsSet(LS_SPOTIFY_PKCE_STATE, state);

  const authUrl = buildSpotifyAuthUrl({
    clientId,
    redirectUri,
    codeChallenge: challenge,
    state
  });

  if (typeof window !== 'undefined' && window.location) {
    window.location.assign(authUrl);
  }
  return authUrl;
}

export async function handleSpotifyRedirectCallback({
  search = typeof window !== 'undefined' ? window.location.search : '',
  redirectUri = getSpotifyRedirectUri(),
  fetchImpl = fetch
} = {}) {
  if (!search) return { handled: false };
  const params = new URLSearchParams(search);
  const code = params.get('code');
  const error = params.get('error');
  const returnedState = params.get('state');

  if (!code && !error) {
    return { handled: false };
  }

  // URL in der Browser-Zeile sauber halten
  if (typeof window !== 'undefined' && window.history?.replaceState) {
    const cleanUrl = `${window.location.pathname}${window.location.hash || ''}`;
    window.history.replaceState({}, document?.title || '', cleanUrl);
  }

  if (error) {
    lsRemove(LS_SPOTIFY_PKCE_VERIFIER);
    lsRemove(LS_SPOTIFY_PKCE_STATE);
    return {
      handled: true,
      ok: false,
      error: error === 'access_denied'
        ? 'Spotify-Verbindung wurde abgebrochen.'
        : `Spotify-Anmeldung fehlgeschlagen (${error}).`
    };
  }

  const expectedState = lsGet(LS_SPOTIFY_PKCE_STATE);
  const verifier = lsGet(LS_SPOTIFY_PKCE_VERIFIER);
  const clientId = getSpotifyClientId();

  if (expectedState && returnedState && expectedState !== returnedState) {
    lsRemove(LS_SPOTIFY_PKCE_VERIFIER);
    lsRemove(LS_SPOTIFY_PKCE_STATE);
    return {
      handled: true,
      ok: false,
      error: 'Spotify-Sicherheitsprüfung (State) fehlgeschlagen – bitte erneut versuchen.'
    };
  }

  if (!verifier || !clientId) {
    return {
      handled: true,
      ok: false,
      error: 'Spotify-Code-Verifier oder Client ID fehlt.'
    };
  }

  const body = new URLSearchParams({
    client_id: clientId,
    grant_type: 'authorization_code',
    code,
    redirect_uri: redirectUri,
    code_verifier: verifier
  });

  const response = await fetchImpl('https://accounts.spotify.com/api/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString()
  });

  lsRemove(LS_SPOTIFY_PKCE_VERIFIER);
  lsRemove(LS_SPOTIFY_PKCE_STATE);

  if (!response.ok) {
    return {
      handled: true,
      ok: false,
      error: `Spotify-Token-Abruf fehlgeschlagen (HTTP ${response.status}). Prüfe Client ID & Redirect-URI.`
    };
  }

  const data = await response.json();
  const expiresIn = Number(data.expires_in) || 3600;
  const tokens = saveSpotifyTokens({
    accessToken: data.access_token,
    refreshToken: data.refresh_token || '',
    expiresAt: Date.now() + expiresIn * 1000,
    scope: data.scope || SPOTIFY_SCOPES
  });

  return { handled: true, ok: true, tokens };
}

export async function refreshSpotifyToken({ fetchImpl = fetch } = {}) {
  const current = getSpotifyTokens();
  const clientId = getSpotifyClientId();
  if (!current?.refreshToken || !clientId) {
    clearSpotifyTokens();
    throw new Error('Spotify-Sitzung abgelaufen – bitte erneut verbinden.');
  }

  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: current.refreshToken,
    client_id: clientId
  });

  const response = await fetchImpl('https://accounts.spotify.com/api/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString()
  });

  if (response.status === 400 || response.status === 401) {
    clearSpotifyTokens();
    throw new Error('Spotify-Sitzung abgelaufen – bitte erneut verbinden.');
  }
  if (!response.ok) {
    throw new Error(`Spotify-Token-Erneuerung fehlgeschlagen (HTTP ${response.status}).`);
  }

  const data = await response.json();
  const expiresIn = Number(data.expires_in) || 3600;
  const updated = saveSpotifyTokens({
    accessToken: data.access_token,
    refreshToken: data.refresh_token || current.refreshToken,
    expiresAt: Date.now() + expiresIn * 1000,
    scope: data.scope || current.scope || SPOTIFY_SCOPES
  });
  return updated;
}

export async function getValidAccessToken({ fetchImpl = fetch, nowMs = Date.now() } = {}) {
  const tokens = getSpotifyTokens();
  if (!tokens) return null;
  if (tokens.accessToken && tokens.expiresAt - nowMs > 60_000) {
    return tokens.accessToken;
  }
  const refreshed = await refreshSpotifyToken({ fetchImpl });
  return refreshed.accessToken;
}

// ─── Smart-Polling & 60-FPS-Interpolation ────────────────────────────────────

export class SpotifySmartPoller {
  constructor(options = {}) {
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.driftThresholdMs = options.driftThresholdMs ?? DRIFT_JUMP_THRESHOLD_MS;
    this.fetchImpl = options.fetchImpl || ((...args) => fetch(...args));
    this.nowPerf = options.nowPerf || (() => performance.now());
    this.nowWall = options.nowWall || (() => Date.now());
    this.onTrackChange = options.onTrackChange || (() => {});
    this.onPlaybackUpdate = options.onPlaybackUpdate || (() => {});
    this.onRateLimit = options.onRateLimit || (() => {});
    this.onAuthError = options.onAuthError || (() => {});

    this.active = false;
    this.timerId = null;
    this.inFlight = false;
    this.rateLimitedUntilWallMs = 0;

    this.isPlaying = false;
    this.lastTrackId = null;
    this.lastTrack = null;
    this.anchorProgressMs = 0;
    this.anchorPerfMs = this.nowPerf();
    this.correctionMs = 0; // kleine Abweichung, die ab dem Anker über 1 s eingeblendet wird
  }

  setActive(enabled) {
    const shouldRun = Boolean(enabled) && isSpotifyConnected();
    if (shouldRun === this.active) {
      if (shouldRun && !this.timerId && !this.inFlight) {
        this._scheduleNext(0);
      }
      return;
    }

    this.active = shouldRun;
    if (this.timerId) {
      clearTimeout(this.timerId);
      this.timerId = null;
    }

    if (this.active) {
      this._scheduleNext(0);
    }
  }

  _scheduleNext(delayMs) {
    if (!this.active) return;
    if (this.timerId) {
      clearTimeout(this.timerId);
    }
    const safeDelay = Math.max(0, delayMs);
    this.timerId = setTimeout(async () => {
      this.timerId = null;
      if (!this.active) return;
      const result = await this.pollOnce();
      if (!this.active) return;
      if (result && result.retryAfterSec) {
        this._scheduleNext(result.retryAfterSec * 1000);
      } else {
        this._scheduleNext(this.pollIntervalMs);
      }
    }, safeDelay);
  }

  _rawInterpolatedMs(perfNow = this.nowPerf()) {
    if (!this.isPlaying) return this.anchorProgressMs;
    const elapsedMs = Math.max(0, perfNow - this.anchorPerfMs);
    return this.anchorProgressMs + elapsedMs + this.correctionMs * Math.min(1, elapsedMs / 1000);
  }

  getInterpolatedState(perfNow = this.nowPerf(), offsetMs = getSpotifyOffsetMs()) {
    const rawMs = this._rawInterpolatedMs(perfNow);
    return {
      connected: isSpotifyConnected(),
      playing: this.isPlaying,
      trackId: this.lastTrackId,
      track: this.lastTrack,
      timeSec: Math.max(0, (rawMs + offsetMs) / 1000),
      rawMs
    };
  }

  async pollOnce() {
    if (!isSpotifyConnected()) {
      this.setActive(false);
      return { status: 'disconnected' };
    }

    const wallNow = this.nowWall();
    if (wallNow < this.rateLimitedUntilWallMs) {
      const remainingSec = Math.ceil((this.rateLimitedUntilWallMs - wallNow) / 1000);
      return { status: 429, retryAfterSec: remainingSec };
    }

    if (this.inFlight) return { status: 'busy' };
    this.inFlight = true;

    try {
      let token = await getValidAccessToken({ fetchImpl: this.fetchImpl, nowMs: wallNow });
      if (!token) {
        this.setActive(false);
        return { status: 'disconnected' };
      }

      const fetchPlayback = async (bearer) => {
        const tBefore = this.nowPerf();
        const res = await this.fetchImpl('https://api.spotify.com/v1/me/player/currently-playing', {
          method: 'GET',
          headers: { Authorization: `Bearer ${bearer}` }
        });
        const tAfter = this.nowPerf();
        return { res, tBefore, tAfter };
      };

      let { res, tBefore, tAfter } = await fetchPlayback(token);

      if (res.status === 401) {
        try {
          const refreshed = await refreshSpotifyToken({ fetchImpl: this.fetchImpl });
          token = refreshed.accessToken;
          ({ res, tBefore, tAfter } = await fetchPlayback(token));
        } catch (err) {
          disconnectSpotify();
          this.setActive(false);
          this.onAuthError(err.message || 'Spotify-Anmeldung abgelaufen – bitte neu verbinden.');
          return { status: 401 };
        }
        if (res.status === 401) {
          disconnectSpotify();
          this.setActive(false);
          this.onAuthError('Spotify-Anmeldung abgelaufen – bitte neu verbinden.');
          return { status: 401 };
        }
      }

      if (res.status === 429) {
        const headerVal = res.headers?.get ? res.headers.get('Retry-After') : '15';
        const retrySec = Math.max(5, Number.parseInt(headerVal || '15', 10) || 15);
        this.rateLimitedUntilWallMs = this.nowWall() + retrySec * 1000;
        this.onRateLimit(retrySec);
        return { status: 429, retryAfterSec: retrySec };
      }

      if (res.status === 204) {
        this.isPlaying = false;
        this.onPlaybackUpdate({
          connected: true,
          playing: false,
          track: this.lastTrack,
          progressMs: this.anchorProgressMs,
          jumped: false
        });
        return { status: 204 };
      }

      if (!res.ok) {
        return { status: res.status };
      }

      const data = await res.json();
      if (!data || !data.item || !data.item.id) {
        this.isPlaying = false;
        this.onPlaybackUpdate({
          connected: true,
          playing: false,
          track: null,
          progressMs: 0,
          jumped: false
        });
        return { status: 200 };
      }

      const item = data.item;
      const trackId = String(item.id);
      const trackInfo = {
        spotifyId: trackId,
        title: String(item.name || 'Unbekannter Titel'),
        artist: Array.isArray(item.artists)
          ? item.artists.map((a) => a.name).filter(Boolean).join(', ')
          : '',
        durationSec: Math.round((Number(item.duration_ms) || 0) / 1000)
      };

      const nextPlaying = Boolean(data.is_playing);
      const halfRttMs = nextPlaying ? Math.round(Math.max(0, tAfter - tBefore) / 2) : 0;
      const adjustedProgressMs = Math.max(0, (Number(data.progress_ms) || 0) + halfRttMs);
      const prevLocalMs = this._rawInterpolatedMs(tAfter);

      const trackChanged = trackId !== this.lastTrackId;
      let jumped = false;

      if (trackChanged) {
        this.lastTrackId = trackId;
        this.lastTrack = trackInfo;
        this.isPlaying = nextPlaying;
        this.anchorProgressMs = adjustedProgressMs;
        this.anchorPerfMs = tAfter;
        this.correctionMs = 0;
        jumped = true;
        await this.onTrackChange(trackInfo);
      } else {
        const playStateChanged = nextPlaying !== this.isPlaying;
        const driftMs = adjustedProgressMs - prevLocalMs;
        if (playStateChanged || Math.abs(driftMs) > this.driftThresholdMs) {
          this.isPlaying = nextPlaying;
          this.anchorProgressMs = adjustedProgressMs;
          this.anchorPerfMs = tAfter;
          this.correctionMs = 0;
          jumped = true;
        } else if (nextPlaying) {
          // Mini-Drift (<= 600 ms) gleichmäßig über 1 s ausgleichen statt zu springen
          this.anchorProgressMs = prevLocalMs;
          this.anchorPerfMs = tAfter;
          this.correctionMs = driftMs;
        }
      }

      this.onPlaybackUpdate({
        connected: true,
        playing: this.isPlaying,
        track: trackInfo,
        progressMs: this.anchorProgressMs,
        jumped
      });

      return { status: 200, trackChanged, jumped };
    } catch (err) {
      if (err?.message && err.message.includes('abgelaufen')) {
        this.setActive(false);
        this.onAuthError(err.message);
      }
      return { status: 'error', error: err };
    } finally {
      this.inFlight = false;
    }
  }
}
