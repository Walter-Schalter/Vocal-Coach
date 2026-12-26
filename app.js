import {
  openDB,
  cleanupLegacyUltraStarSongs,
  getAllSongs,
  getSong,
  getSongBySpotifyId,
  importPlaylistPackage,
  exportBackup,
  importBackup,
  saveSong,
  deleteSong,
  getVoiceProfile,
  saveVoiceProfile,
  saveTakeSession,
  updateTakeSessionAiFeedback,
  getAllSessions,
  deleteSessions,
  restoreSessions
} from './db.js';

import {
  MODEL_PRESETS,
  getGeminiSettings,
  saveGeminiSettings,
  resolveModelId,
  requestAiVocalCoaching
} from './ai-coach.js';

import {
  getSpotifyRedirectUri,
  getSpotifyClientId,
  saveSpotifyClientId,
  getSpotifyOffsetMs,
  saveSpotifyOffsetMs,
  isSpotifyConnected,
  startSpotifyLogin,
  handleSpotifyRedirectCallback,
  disconnectSpotify,
  SpotifySmartPoller
} from './spotify-sync.js';

const LS_LAST_SONG = 'vc_last_song_id';
const LS_ONBOARDING_SKIPPED = 'vc_onboarding_skipped';
const LS_RECAL_ASKED = 'vc_recalibration_asked';
const LS_MIC_DEVICE_ID = 'vc_mic_device_id';
const MIC_AUTO_VALUE = 'auto';
const BLUETOOTH_MIC_LABEL_RE = /bluetooth|headset|hands-?free|\bsco\b|earbuds|\bbuds\b|airpods/i;

/** Erkennt anhand des Labels, ob ein Audio-Eingang ein Bluetooth-/Headset-Mikrofon ist. */
export function isBluetoothMicLabel(label = '') {
  return BLUETOOTH_MIC_LABEL_RE.test(String(label || ''));
}

/**
 * Wählt die Mikrofon-deviceId.
 * - storedId (≠ auto) und im Gerätelisting vorhanden → genau dieses Gerät.
 * - Automatisch: gibt es sowohl ein Bluetooth-Headset-Mikro als auch ein internes Mikro,
 *   wird das interne gewählt (Bluetooth bleibt im A2DP-Stereo-Modus).
 * - Sonst null (Browser-Standard).
 */
export function pickPreferredMicDevice(devices = [], storedId = MIC_AUTO_VALUE) {
  const inputs = (devices || []).filter((d) => d && d.kind === 'audioinput' && d.deviceId);
  if (storedId && storedId !== MIC_AUTO_VALUE) {
    const manual = inputs.find((d) => d.deviceId === storedId);
    if (manual) return manual.deviceId;
  }
  const internal = inputs.filter(
    (d) => d.deviceId !== 'default' && d.deviceId !== 'communications' && !isBluetoothMicLabel(d.label)
  );
  const hasBluetooth = inputs.some((d) => isBluetoothMicLabel(d.label));
  if (hasBluetooth && internal.length > 0) {
    return internal[0].deviceId;
  }
  return null;
}
const LRCLIB_CLIENT_HEADER = 'StimmCoach-PWA/1.0 (https://walter-schalter.github.io/Vocal-Coach/)';
const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

// ─── Reine Musik-, Lyrics- & Analyse-Helfer (exportiert für Tests) ────────────

export function midiToHz(midi) {
  if (!Number.isFinite(midi)) return 0;
  return 440 * Math.pow(2, (midi - 69) / 12);
}

export function hzToMidi(hz) {
  if (!Number.isFinite(hz) || hz <= 0) return null;
  return 69 + 12 * Math.log2(hz / 440);
}

export function midiToNoteName(midi) {
  if (!Number.isFinite(midi)) return '--';
  const rounded = Math.round(midi);
  const octave = Math.floor(rounded / 12) - 1;
  const note = NOTE_NAMES[((rounded % 12) + 12) % 12];
  return `${note}${octave}`;
}

export function formatClock(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
  const total = Math.floor(seconds);
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

export function formatAiScore(score, unit = '') {
  return Number.isFinite(score) ? `${score}${unit}` : '–';
}

/** Stabilität als Text; null = zu wenig gehaltene Töne für eine ehrliche Aussage. */
export function formatStability(pct) {
  return Number.isFinite(pct) ? `${pct} %` : '– (Zu wenig gehaltene Töne)';
}

/** Grund, warum ein Take nicht gespeichert wird, oder null. */
export function takeRejectReason(lengthMs, voicedFrames) {
  if (lengthMs < 3000) return 'zu kurz';
  return voicedFrames > 0 ? null : 'kein Gesang erkannt';
}

/** Liest die Versionsnummer aus dem Quelltext von sw.js (einzige Stelle, an der sie steht). */
export function parseAppVersion(swSource) {
  return /CACHE_NAME = 'vocal-coach-cache-v(\d+)'/.exec(swSource)?.[1] ?? null;
}

export function classifyVocalZone(midi, profile) {
  if (!Number.isFinite(midi) || !profile || !Number.isFinite(profile.passaggioMidi)) {
    return { zone: 'none', label: 'Bereich offen' };
  }
  const pass = profile.passaggioMidi;
  if (Math.abs(midi - pass) <= 2.0) {
    return { zone: 'passaggio', label: 'Übergangszone' };
  }
  if (midi < pass - 2.0) {
    return { zone: 'low', label: 'Tiefer Bereich' };
  }
  return { zone: 'high', label: 'Hoher Bereich' };
}

export function computeAutoOctaveShift(notes, profile) {
  if (!Array.isArray(notes) || notes.length === 0) return 0;
  const midis = notes
    .map((n) => (Array.isArray(n) ? Number(n[2]) : NaN))
    .filter((m) => Number.isFinite(m));
  if (midis.length === 0) return 0;

  const songMedian = medianOf(midis);
  const isCalibrated = Boolean(
    profile &&
    profile.calibrated &&
    Number.isFinite(profile.lowMidi) &&
    Number.isFinite(profile.highMidi)
  );
  // Fallback C3 (48) – F4 (65) für Bariton (Mitte 56,5; Standardfenster A2–G4 Mitte 56,0)
  const vocalCenter = isCalibrated
    ? (profile.lowMidi + profile.highMidi) / 2
    : (48 + 65) / 2;

  const candidates = [0, -12, 12];
  let bestShift = 0;
  let bestDist = Math.abs(songMedian - vocalCenter);
  for (const shift of candidates) {
    const dist = Math.abs(songMedian + shift - vocalCenter);
    if (dist < bestDist - 1e-6) {
      bestDist = dist;
      bestShift = shift;
    }
  }
  return bestShift;
}

function percentileSorted(sorted, q) {
  if (!sorted.length) return 56;
  if (sorted.length === 1) return sorted[0];
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  const weight = pos - lo;
  return sorted[lo] * (1 - weight) + sorted[hi] * weight;
}

export function computePercentileViewportBounds(
  notes,
  octaveShift = 0,
  fallbackMin = 45,
  fallbackMax = 67
) {
  if (!Array.isArray(notes) || notes.length === 0) {
    const mid = (fallbackMin + fallbackMax) / 2;
    return { minMidi: mid - 9, maxMidi: mid + 9 };
  }

  const shifted = notes
    .map((n) => (Array.isArray(n) ? Number(n[2]) + octaveShift : NaN))
    .filter((m) => Number.isFinite(m))
    .sort((a, b) => a - b);

  if (shifted.length === 0) {
    const mid = (fallbackMin + fallbackMax) / 2;
    return { minMidi: mid - 9, maxMidi: mid + 9 };
  }

  const p10 = percentileSorted(shifted, 0.10);
  const p90 = percentileSorted(shifted, 0.90);
  const center = (p10 + p90) / 2;
  const coreSpan = Math.max(0, p90 - p10);
  const span = coreSpan > 13
    ? Math.min(24, coreSpan + 4)
    : Math.max(16, Math.min(18, coreSpan + 5));

  return {
    minMidi: center - span / 2,
    maxMidi: center + span / 2
  };
}

export function findActiveTargetNote(notes, timeSec, octaveShift = 0, toleranceSec = 0.08) {
  if (!Array.isArray(notes) || notes.length === 0 || !Number.isFinite(timeSec)) {
    return null;
  }

  let bestExact = null;
  let bestTol = null;
  let bestTolDist = Infinity;

  for (const n of notes) {
    if (!Array.isArray(n) || n.length < 3) continue;
    const startSec = Number(n[0]);
    const endSec = Number(n[1]);
    const rawMidi = Number(n[2]);
    if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || !Number.isFinite(rawMidi)) continue;

    if (timeSec >= startSec && timeSec <= endSec) {
      bestExact = { startSec, endSec, rawMidi, targetMidi: rawMidi + octaveShift };
      break;
    }

    if (timeSec >= startSec - toleranceSec && timeSec <= endSec + toleranceSec) {
      const dist = timeSec < startSec ? startSec - timeSec : timeSec - endSec;
      if (dist < bestTolDist) {
        bestTolDist = dist;
        bestTol = { startSec, endSec, rawMidi, targetMidi: rawMidi + octaveShift };
      }
    }
  }

  return bestExact || bestTol;
}

export function evaluatePitchAgainstTarget(sungMidi, targetMidi) {
  if (!Number.isFinite(sungMidi) || !Number.isFinite(targetMidi)) {
    return { centsDiff: 0, status: 'idle', color: '#06B6D4', arrow: '' };
  }
  const centsDiff = Math.round((sungMidi - targetMidi) * 100);
  const absCents = Math.abs(centsDiff);
  if (absCents <= 35) {
    return { centsDiff, status: 'good', color: '#10B981', arrow: '' };
  }
  const arrow = centsDiff < 0 ? '↑' : '↓';
  if (absCents <= 70) {
    return { centsDiff, status: 'warn', color: '#F59E0B', arrow };
  }
  return { centsDiff, status: 'bad', color: '#EF4444', arrow };
}

export function findSyncLyricPair(lyrics, timeSec) {
  if (!Array.isArray(lyrics) || lyrics.length === 0) {
    return { currentIndex: -1, currentText: 'Kein Text hinterlegt', nextText: '' };
  }

  const timedIndices = [];
  for (let i = 0; i < lyrics.length; i += 1) {
    if (Number.isFinite(lyrics[i]?.timeSec)) {
      timedIndices.push(i);
    }
  }

  if (timedIndices.length === 0) {
    return {
      currentIndex: 0,
      currentText: lyrics[0].text || '',
      nextText: lyrics[1]?.text || ''
    };
  }

  let currentIndex = -1;
  for (const idx of timedIndices) {
    if (lyrics[idx].timeSec <= timeSec + 0.12) {
      currentIndex = idx;
    }
  }

  if (currentIndex === -1) {
    const firstIdx = timedIndices[0];
    return {
      currentIndex: -1,
      currentText: 'Bereit…',
      nextText: lyrics[firstIdx]?.text || ''
    };
  }

  return {
    currentIndex,
    currentText: lyrics[currentIndex]?.text || '',
    nextText: lyrics[currentIndex + 1]?.text || ''
  };
}

const HOLD_MS = 250; // so lange bleiben Linie, Punkt und Notenanzeige bei kurzen Aussetzern stehen

/** Gemeinsame Glättung für Live-Anzeige und Leuchtspur: ruhig auf gehaltenen Tönen, schnell bei Notenwechseln. */
export class PitchSmoother {
  constructor() {
    this.reset();
  }

  reset() {
    this.midi = null;
    this.rawMidi = null;
    this.ts = 0;
    this.sawGap = false;
  }

  markGap() {
    this.sawGap = true;
  }

  push(rawMidi, ts) {
    const dSemi = Math.abs(rawMidi - this.rawMidi);
    const restarted =
      this.midi === null ||
      ts - this.ts > HOLD_MS ||
      dSemi > 6.0 ||
      (this.sawGap && dSemi > 4.0);
    const bridged = this.sawGap && !restarted;

    if (restarted) {
      this.midi = rawMidi;
    } else {
      // alpha 0.20 bis 0,3 Halbtöne Abstand, ansteigend auf 0.75 ab 0,8 Halbtönen
      const diff = rawMidi - this.midi;
      const jump = Math.min(1, Math.max(0, (Math.abs(diff) - 0.3) / 0.5));
      this.midi += (0.20 + 0.55 * jump) * diff;
    }
    this.rawMidi = rawMidi;
    this.ts = ts;
    this.sawGap = false;
    return { midi: this.midi, restarted, bridged };
  }
}

/** Angezeigte Note beim freien Singen: wechselt erst, wenn die Stimme mehr als 65 ct entfernt ist. */
export function pickDisplayNote(midi, currentNote) {
  return currentNote !== null && Math.abs(midi - currentNote) <= 0.65 ? currentNote : Math.round(midi);
}

/** Bildmitte beim freien Singen (±9 Halbtöne): rückt nur nach, wenn die Stimme näher als 3 Halbtöne am Rand ist. */
export function followViewportCenter(midi, center) {
  return Math.max(midi - 6, Math.min(midi + 6, center));
}

export function buildPitchRenderModel(pitchTrail, now, windowMs = 5500) {
  const segments = [];
  const bridges = [];
  const smoother = new PitchSmoother();
  let currentSeg = [];
  let prevRendered = null;

  for (const pt of pitchTrail) {
    if (pt.break) {
      smoother.markGap();
      continue;
    }
    if (!Number.isFinite(pt.midi)) continue;
    const age = now - pt.ts;
    if (age > windowMs + 250) continue;

    const { midi, restarted, bridged } = smoother.push(pt.midi, pt.ts);
    const point = { ts: pt.ts, midi, zone: pt.zone, inHoldBand: pt.inHoldBand };

    if ((restarted || bridged) && currentSeg.length > 0) {
      segments.push(currentSeg);
      currentSeg = [];
    }
    if (bridged) bridges.push({ from: prevRendered, to: point });
    currentSeg.push(point);
    prevRendered = point;
  }

  if (currentSeg.length > 0) {
    segments.push(currentSeg);
  }

  return { segments, bridges, latestRendered: prevRendered };
}

export function parseLrcLyrics(syncedLyrics = '', plainLyrics = '') {
  const syncedText = typeof syncedLyrics === 'string' ? syncedLyrics.trim() : '';
  if (syncedText) {
    const lines = [];
    const rawLines = syncedText.split(/\r?\n/);
    const timeTagRegex = /\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/g;

    for (const rawLine of rawLines) {
      const timestamps = [];
      let match;
      timeTagRegex.lastIndex = 0;
      while ((match = timeTagRegex.exec(rawLine)) !== null) {
        const mins = parseInt(match[1], 10);
        const secs = parseInt(match[2], 10);
        const fracRaw = match[3] || '0';
        const frac = parseInt(fracRaw, 10) / Math.pow(10, fracRaw.length);
        timestamps.push(mins * 60 + secs + frac);
      }

      const lyricBody = rawLine.replace(/\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/g, '').trim();
      if (timestamps.length > 0 && lyricBody) {
        for (const t of timestamps) {
          lines.push({ timeSec: Number(t.toFixed(3)), text: lyricBody });
        }
      }
    }

    lines.sort((a, b) => a.timeSec - b.timeSec);
    if (lines.length > 0) return lines;
  }

  const plain = typeof plainLyrics === 'string' ? plainLyrics.trim() : '';
  if (!plain) return [];
  return plain
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((text) => ({ timeSec: null, text }));
}

export async function searchLrclib(query, fetchImpl = fetch) {
  const cleanQuery = String(query || '').trim();
  if (!cleanQuery) return [];

  const url = `https://lrclib.net/api/search?q=${encodeURIComponent(cleanQuery)}`;
  const response = await fetchImpl(url, {
    method: 'GET',
    headers: {
      'Lrclib-Client': LRCLIB_CLIENT_HEADER
    }
  });

  if (!response.ok) {
    throw new Error(`LRCLIB-Abfrage fehlgeschlagen (HTTP ${response.status}).`);
  }

  const data = await response.json();
  if (!Array.isArray(data)) return [];

  const normalized = data.map((item) => {
    const syncedLyrics = typeof item.syncedLyrics === 'string' ? item.syncedLyrics : '';
    const plainLyrics = typeof item.plainLyrics === 'string' ? item.plainLyrics : '';
    const hasSynced = syncedLyrics.trim().length > 0;
    return {
      lrclibId: item.id,
      title: String(item.trackName || item.name || 'Unbekannter Titel').trim(),
      artist: String(item.artistName || 'Unbekannter Artist').trim(),
      album: String(item.albumName || '').trim(),
      durationSec: Number.isFinite(item.duration) ? Math.round(item.duration) : 0,
      syncedLyrics,
      plainLyrics,
      hasSynced,
      instrumental: Boolean(item.instrumental)
    };
  });

  normalized.sort((a, b) => Number(b.hasSynced) - Number(a.hasSynced));
  return normalized;
}

function medianOf(arr) {
  if (!arr.length) return 0;
  const sorted = [...arr].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** ~200-ms-Mittel der rohen Tonhöhe (gleicht Vibrato aus) und Erkennung, ob ein Ton seit ~300 ms ruhig steht. */
class HeldToneTracker {
  constructor() {
    this.reset();
  }

  reset() {
    this.raw = [];
    this.averages = [];
    this.startTs = null;
    this.lastTs = null;
  }

  push(midi, ts) {
    if (this.lastTs !== null && ts - this.lastTs > 140) this.reset();
    if (this.startTs === null) this.startTs = ts;
    this.lastTs = ts;

    this.raw.push({ ts, midi });
    while (this.raw[0].ts <= ts - 200) this.raw.shift();
    const avg = this.raw.reduce((sum, p) => sum + p.midi, 0) / this.raw.length;

    this.averages.push({ ts, avg });
    while (this.averages[0].ts < ts - 100) this.averages.shift();
    const values = this.averages.map((p) => p.avg);
    // 200-ms-Mittel, die 100 ms lang um höchstens 10 ct wandern = 300 ms ruhiger Ton
    const steady = ts - this.startTs >= 280 && Math.max(...values) - Math.min(...values) <= 0.10;
    return { avg, steady };
  }

  /** Mittel der letzten ~120 ms, wenn die rohe Tonhöhe dort fast still steht (kurze Noten), sonst null. */
  flatMidi() {
    const midis = this.raw.slice(-6).map((p) => p.midi);
    if (midis.length < 6 || Math.max(...midis) - Math.min(...midis) > 0.12) return null;
    return midis.reduce((sum, m) => sum + m, 0) / 6;
  }

  /** Mittelung auf der neuen Note beginnen, damit die alte nicht nachwirkt. */
  restartOnFlat() {
    this.raw = this.raw.slice(-6);
    this.averages = [];
    this.startTs = this.raw[0].ts;
  }
}

export class TakeAnalyzer {
  constructor(options = {}) {
    this.silenceThresholdMs = options.silenceThresholdMs ?? 80;
    this.sagCentsThreshold = options.sagCentsThreshold ?? 25;
    this.sagCentsMax = options.sagCentsMax ?? 80;
    this.stableDiffThreshold = options.stableDiffThreshold ?? 20;
    this.noteChangeCents = options.noteChangeCents ?? 70;
    this.maxTransitionMs = options.maxTransitionMs ?? 400;
    this.resettleMs = options.resettleMs ?? 700;
    this.minHintHoldMs = options.minHintHoldMs ?? 2500;
    this.reset();
  }

  reset() {
    this.startTs = null;
    this.lastTs = null;
    this.lastVoicedTs = null;
    this.voicedFrames = 0;
    this.stableFrames = 0;
    this.judgedFrames = 0;
    this.minMidi = null;
    this.maxMidi = null;
    this.tracker = new HeldToneTracker();
    this._resetPhrase();
    this.saggingPhrases = 0;
    this.lastSagEvent = null;
    this.activeHint = {
      text: 'Singe frei los oder starte eine Übung – deine Linie zeigt dir sofort jede Schwankung.',
      severity: 'neutral',
      shownAt: 0,
      lockedUntil: 0
    };
  }

  _resetPhrase() {
    this.tracker.reset();
    this.phraseStartTs = null;
    this.tailFrames = [];
    this.heldMidi = null; // aktueller Bezugston für die Stabilität
    this.noteMidi = null; // Tonhöhe, mit der die aktuelle Note begonnen hat
    this.pendingFrames = []; // noch nicht bewertete Frames abseits des Bezugstons
    this.steadyRunMs = 0;
  }

  /** Absacken der laufenden Phrase in Cent gegenüber der gehaltenen letzten Note (0 = nicht abgesackt). */
  _phraseSagCents() {
    if (this.noteMidi === null || this.lastVoicedTs - this.phraseStartTs < 350) return 0;
    const endMidi = this.tailFrames.reduce((sum, f) => sum + f.midi, 0) / this.tailFrames.length;
    const cents = Math.round((this.noteMidi - endMidi) * 100);
    return cents >= this.sagCentsThreshold && cents <= this.sagCentsMax ? cents : 0;
  }

  _endPhrase(endTs) {
    const cents = this._phraseSagCents();
    if (cents > 0) {
      this.saggingPhrases += 1;
      this.lastSagEvent = { ts: endTs, cents };
      this._setHint(
        'Spannung bis nach der letzten Silbe halten – Ton ist am Ende abgesackt.',
        'warn',
        endTs
      );
    }
    this._resetPhrase();
  }

  /** 1 bis 5 ct Abweichung vom gehaltenen Ton, danach fallend auf 0 bei 20 ct. */
  _toneCredit(avg) {
    const offCents = Math.abs(avg - this.heldMidi) * 100;
    return Math.max(0, Math.min(1, (this.stableDiffThreshold - offCents) / 15));
  }

  _startTone(midi) {
    this.heldMidi = midi;
    this.pendingFrames = [];
  }

  /** Bewertet ein Frame gegen den gehaltenen Ton; Notenwechsel zählen weder positiv noch negativ. */
  _judgeStability(midi, ts) {
    const { avg, steady } = this.tracker.push(midi, ts);
    const offCents = (m) => (this.heldMidi === null ? Infinity : Math.abs(m - this.heldMidi) * 100);
    if (offCents(avg) <= this.stableDiffThreshold) {
      this.judgedFrames += this.pendingFrames.length + 1;
      this.stableFrames += this._toneCredit(avg);
      this.pendingFrames = [];
      return true;
    }

    const pending = this.pendingFrames;
    pending.push({ ts, avg });
    const offToneMs = ts - pending[0].ts;

    // Neue Note: die Frames auf dem neuen Ton zählen, der Übergang davor nur, wenn er zu lang war
    const flatMidi = this.tracker.flatMidi();
    const isFlatNote = flatMidi !== null && offCents(flatMidi) >= this.noteChangeCents;
    if (isFlatNote || (steady && offCents(avg) >= this.noteChangeCents)) {
      const onTone = Math.min(pending.length, 6);
      const isQuickChange = offToneMs <= (isFlatNote ? 300 : this.maxTransitionMs);
      this.judgedFrames += isQuickChange ? onTone : pending.length;
      this.stableFrames += onTone;
      this._startTone(isFlatNote ? flatMidi : avg);
      this.noteMidi = this.heldMidi;
      if (isFlatNote) this.tracker.restartOnFlat();
      return true;
    }

    if (offToneMs >= this.resettleMs) {
      // Weites Vibrato oder leicht verschobener Ton: Mitte der letzten 700 ms wird Bezugston, falls sie nicht wandert
      const mean = (list) => list.reduce((sum, p) => sum + p.avg, 0) / list.length;
      const half = Math.floor(pending.length / 2);
      if (Math.abs(mean(pending.slice(0, half)) - mean(pending.slice(half))) <= 0.10) {
        const settled = [...pending];
        const isNewNote = offCents(mean(settled)) >= this.noteChangeCents;
        this._startTone(mean(settled));
        if (isNewNote) this.noteMidi = this.heldMidi;
        this.judgedFrames += settled.length;
        for (const p of settled) this.stableFrames += this._toneCredit(p.avg);
        return true;
      }
      pending.shift();
      this.judgedFrames += 1;
    }
    return false;
  }

  /** Tonumfang: nur Tonhöhen, die ~100 ms innerhalb eines Halbtons gehalten werden (keine Einzel-Ausreißer). */
  _updateRange(ts) {
    const midis = this.tailFrames.map((f) => f.midi);
    if (ts - this.tailFrames[0].ts < 90 || Math.max(...midis) - Math.min(...midis) > 1) return;
    const held = medianOf(midis);
    if (this.minMidi === null || held < this.minMidi) this.minMidi = held;
    if (this.maxMidi === null || held > this.maxMidi) this.maxMidi = held;
  }

  _setHint(text, severity, nowTs) {
    if (
      nowTs < this.activeHint.lockedUntil &&
      !(severity === 'warn' && this.activeHint.severity !== 'warn')
    ) {
      return;
    }
    this.activeHint = {
      text,
      severity,
      shownAt: nowTs,
      lockedUntil: nowTs + this.minHintHoldMs
    };
  }

  pushFrame(frame) {
    const ts = Number.isFinite(frame.timestamp) ? frame.timestamp : Date.now();
    if (this.startTs === null) this.startTs = ts;
    this.lastTs = ts;

    const midi = Number.isFinite(frame.midi) ? frame.midi : hzToMidi(frame.f0);
    const isVoiced = Boolean(frame.voiced) && Number.isFinite(midi);

    if (
      this.phraseStartTs !== null &&
      ts - this.lastVoicedTs >= this.silenceThresholdMs
    ) {
      this._endPhrase(isVoiced ? this.lastVoicedTs + this.silenceThresholdMs : ts);
    }
    if (!isVoiced) return;

    this.voicedFrames += 1;
    const rawMidi = Number.isFinite(frame.rawMidi) ? frame.rawMidi : midi;
    const dt = this.phraseStartTs !== null ? Math.max(0, ts - this.lastVoicedTs) : 0;
    if (this.phraseStartTs === null) this.phraseStartTs = ts;
    this.lastVoicedTs = ts;

    this.tailFrames.push({ ts, midi: rawMidi });
    while (this.tailFrames[0].ts <= ts - 120) this.tailFrames.shift();
    this._updateRange(ts);

    if (this._judgeStability(rawMidi, ts)) {
      this.steadyRunMs += dt;
      if (this.steadyRunMs >= 1800) {
        this._setHint('Sehr ruhige, stabile Tonführung – genau so weitertragen.', 'good', ts);
      }
    } else {
      this.steadyRunMs = Math.max(0, this.steadyRunMs - dt * 0.5);
    }

    if (ts >= this.activeHint.lockedUntil && this.activeHint.severity !== 'neutral' && this.steadyRunMs < 1500) {
      this._setHint('Achte auf gleichmäßigen Atemfluss und ruhige Phrasenenden.', 'neutral', ts);
    }
  }

  getLiveBannerHint(nowTs = Date.now()) {
    if (nowTs >= this.activeHint.lockedUntil && this.activeHint.severity === 'warn') {
      return {
        text: 'Achte auf gleichmäßigen Atemfluss bis zum Ende jeder Zeile.',
        severity: 'neutral'
      };
    }
    return {
      text: this.activeHint.text,
      severity: this.activeHint.severity
    };
  }

  getSummary(endTs = Date.now()) {
    const durationSec = this.startTs !== null
      ? Math.max(1, Math.round(((this.lastTs ?? endTs) - this.startTs) / 1000))
      : 0;
    // Unter 2 s (100 Frames bei 50 fps) oder unter der Hälfte bewerteter Frames wäre der Wert Zufall
    const isJudgeable = this.judgedFrames >= 100 && this.judgedFrames >= this.voicedFrames * 0.5;
    const stabilityPct = isJudgeable
      ? Math.round((this.stableFrames / this.judgedFrames) * 100)
      : null;
    const hasRange = this.minMidi !== null && this.maxMidi !== null;
    const minNote = hasRange ? midiToNoteName(this.minMidi) : '--';
    const maxNote = hasRange ? midiToNoteName(this.maxMidi) : '--';
    return {
      voicedFrames: this.voicedFrames,
      durationSec,
      stabilityPct,
      minMidi: this.minMidi,
      maxMidi: this.maxMidi,
      minNote,
      maxNote,
      rangeText: hasRange ? `${minNote} – ${maxNote}` : '--',
      // Auch die noch offene letzte Phrase zählen, falls direkt nach dem Ton gestoppt wird
      saggingPhrases: this.saggingPhrases + (this._phraseSagCents() > 0 ? 1 : 0)
    };
  }
}

export class HoldToneDrill {
  constructor(options = {}) {
    this.targetDurationMs = options.targetDurationMs ?? 5000;
    this.toleranceCents = options.toleranceCents ?? 15;
    this.graceMs = options.graceMs ?? 120;
    this.reset();
  }

  reset() {
    this.tracker = new HeldToneTracker();
    this.targetMidi = null;
    this.heldMs = 0;
    this.outOfRangeMs = 0;
    this.lastTs = null;
    this.inRange = false;
    this.diffCents = 0;
    this.completed = false;
    this.completions = 0;
  }

  _setTarget(midi) {
    this.targetMidi = midi;
    this.heldMs = 300; // so lange stand der Ton bereits ruhig
    this.outOfRangeMs = 0;
    this.diffCents = 0;
    this.inRange = true;
    this.completed = false;
  }

  pushFrame({ voiced, midi, rawMidi, timestamp }) {
    const ts = Number.isFinite(timestamp) ? timestamp : Date.now();
    const dt = this.lastTs !== null ? Math.min(120, Math.max(0, ts - this.lastTs)) : 20;
    this.lastTs = ts;
    const sungMidi = Number.isFinite(rawMidi) ? rawMidi : midi;

    if (!voiced || !Number.isFinite(sungMidi)) {
      this.inRange = false;
      this.outOfRangeMs += dt;
      if (this.outOfRangeMs >= 450) {
        // Nach einer Pause beginnt ein neuer Versuch; „Geschafft“ bleibt bis zum nächsten Zielton stehen
        this.tracker.reset();
        this.targetMidi = null;
        if (!this.completed) this.heldMs = 0;
      }
      return this.getState();
    }

    const { avg, steady } = this.tracker.push(sungMidi, ts);
    if (this.targetMidi === null) {
      if (steady) this._setTarget(avg);
      return this.getState();
    }

    const diff = (avg - this.targetMidi) * 100;
    this.diffCents = Math.round(diff);

    if (Math.abs(diff) <= this.toleranceCents) {
      this.inRange = true;
      this.outOfRangeMs = 0;
      if (!this.completed) {
        this.heldMs += dt;
        if (this.heldMs >= this.targetDurationMs) {
          this.heldMs = this.targetDurationMs;
          this.completed = true;
          this.completions += 1;
        }
      }
    } else {
      this.inRange = false;
      this.outOfRangeMs += dt;
      if (steady && (Math.abs(diff) > 50 || this.heldMs === 0)) {
        this._setTarget(avg);
      } else if (this.outOfRangeMs > this.graceMs && !this.completed) {
        this.heldMs = Math.max(0, this.heldMs - dt * 1.5);
      }
    }

    return this.getState();
  }

  getState() {
    const progressPct = Math.min(100, Math.round((this.heldMs / this.targetDurationMs) * 100));
    return {
      targetMidi: this.targetMidi,
      targetNote: this.targetMidi !== null ? midiToNoteName(this.targetMidi) : '--',
      heldMs: this.heldMs,
      targetDurationMs: this.targetDurationMs,
      progressPct,
      inRange: this.inRange,
      diffCents: this.diffCents,
      completed: this.completed,
      completions: this.completions
    };
  }
}

/** Sammelt die Töne eines Kalibrierungsschritts: Schritt 1/3 = 2,5 s Ton, Schritt 2 = Glide bis „Fertig“ (max. 10 s). */
export class CalibrationCollector {
  constructor(step) {
    this.isGlide = step === 2;
    this.neededMs = this.isGlide ? 10000 : 2500;
    this.samples = [];
    this.collectedMs = 0;
  }

  pushFrame({ voiced, midi, rawMidi, timestamp }) {
    const sungMidi = Number.isFinite(rawMidi) ? rawMidi : midi;
    const last = this.samples[this.samples.length - 1];
    if (voiced && Number.isFinite(sungMidi)) {
      // Beim Halteton zählt nur gesungene Zeit, beim Glide die Zeit seit dem ersten Ton
      if (last && !this.isGlide) this.collectedMs += Math.min(100, timestamp - last.ts);
      this.samples.push({ ts: timestamp, midi: sungMidi });
    }
    if (this.isGlide && this.samples.length) this.collectedMs = timestamp - this.samples[0].ts;
    return this.isDone();
  }

  isDone() {
    return this.collectedMs >= this.neededMs;
  }

  getProgressPct() {
    return Math.min(100, Math.round((this.collectedMs / this.neededMs) * 100));
  }

  /** Halteton: Median. Glide: Tonhöhe der letzten ~300 ms, also dort, wo aufgehört wurde. */
  getResultMidi() {
    if (!this.samples.length) return null;
    const endTs = this.samples[this.samples.length - 1].ts;
    const used = this.isGlide ? this.samples.filter((s) => s.ts > endTs - 300) : this.samples;
    return Math.round(medianOf(used.map((s) => s.midi)));
  }
}

/** Profile vor Version 2 enthalten eine zu früh (mitten im Glide) gemessene Übergangszone. */
export function needsRecalibration(profile) {
  return Boolean(profile && profile.calibrated && !(profile.calVersion >= 2));
}

export class PassaggioSlideDrill {
  constructor() {
    this.reset();
  }

  reset() {
    this.reachedLow = false;
    this.reachedPassaggio = false;
    this.reachedHigh = false;
    this.startMidi = null;
    this.lastMidi = null;
    this.maxSpan = 0;
    this.completed = false;
    this.completions = 0;
  }

  pushFrame({ voiced, midi }, profile) {
    if (!voiced || !Number.isFinite(midi)) {
      return this.getState();
    }

    if (profile && profile.calibrated && Number.isFinite(profile.passaggioMidi)) {
      const { zone } = classifyVocalZone(midi, profile);
      if (zone === 'low') this.reachedLow = true;
      if (this.reachedLow && zone === 'passaggio') this.reachedPassaggio = true;
      if (this.reachedLow && this.reachedPassaggio && zone === 'high') {
        if (!this.completed) {
          this.reachedHigh = true;
          this.completed = true;
          this.completions += 1;
        }
      }
    } else {
      if (this.startMidi === null) this.startMidi = midi;
      const span = midi - this.startMidi;
      if (span < -2) {
        this.startMidi = midi;
      }
      this.maxSpan = Math.max(this.maxSpan, midi - this.startMidi);
      this.reachedLow = true;
      if (this.maxSpan >= 4) this.reachedPassaggio = true;
      if (this.maxSpan >= 9 && !this.completed) {
        this.reachedHigh = true;
        this.completed = true;
        this.completions += 1;
      }
    }

    this.lastMidi = midi;
    return this.getState();
  }

  getState() {
    let pct = 0;
    if (this.reachedLow) pct = 33;
    if (this.reachedPassaggio) pct = 66;
    if (this.reachedHigh) pct = 100;
    return {
      reachedLow: this.reachedLow,
      reachedPassaggio: this.reachedPassaggio,
      reachedHigh: this.reachedHigh,
      progressPct: pct,
      completed: this.completed,
      completions: this.completions
    };
  }
}

// ─── DOM-Controller (wird nur im Browser ausgeführt) ─────────────────────────

function initApp() {
  const DEFAULT_PROFILE = {
    id: 'default',
    calibrated: false,
    lowMidi: 45,       // A2 (Bariton-Standardfenster A2–G4)
    lowHz: 110.0,
    passaggioMidi: 57, // A3
    passaggioHz: 220.0,
    highMidi: 67,      // G4
    highHz: 392.0
  };

  const state = {
    activeTab: 'sing',
    drillMode: 'sing', // 'sing' | 'hold' | 'slide'
    profile: { ...DEFAULT_PROFILE },
    songs: [],
    activeSong: null,
    activeLyrics: [],
    lrclibResults: [],
    sessions: [],

    // Audio & Recording
    audioCtx: null,
    micStream: null,
    micSource: null,
    workletNode: null,
    silentGain: null,
    mediaRecorder: null,
    recordedChunks: [],
    recordedBlob: null,
    recordedMimeType: 'audio/webm',
    recordedUrl: null,
    wakeLock: null,
    isRecording: false,
    micBusy: false, // Mikrofon-Start oder Take-Auswertung läuft gerade
    recStartWallMs: 0,

    // Calibration
    calActive: false,
    calStep: 1,
    calCollecting: false,
    calCollector: null,
    calCaptured: {
      lowMidi: null,
      passaggioMidi: null,
      highMidi: null
    },

    // Live Telemetry & Canvas
    latestPitch: null,
    smoother: new PitchSmoother(),
    displayNote: null,
    lastVoicedUiTs: 0,
    pitchTrail: [],
    viewportMinMidi: 47,
    viewportMaxMidi: 65,
    freeViewCenter: null,
    lastDrawTs: 0,
    analyzer: new TakeAnalyzer(),
    holdDrill: new HoldToneDrill(),
    slideDrill: new PassaggioSlideDrill(),
    currentTakeSummary: null,
    currentTakeSessionId: null,
    historyLimit: 20,
    selectedSessionIds: null, // Set der ausgewählten Takes, null = kein Auswahlmodus

    // Target-Bar & Spotify Live-Sync
    octaveShift: 0,
    octaveAuto: true,
    lyricsDrawerOpen: false,
    spotifyPoller: null,
    spotifyRateLimitText: '',
    spotifyLastTrackTitle: '',

    // 1-Tap-Sync Lyrics
    lyricsPlaying: false,
    lyricsPaused: false,
    lyricsAnchorSongSec: 0,
    lyricsAnchorWallMs: 0,
    activeLyricIndex: -1,

    toastTimer: null,
    toastAction: null,
    appVersion: null, // Version des laufenden Codes
    swRegistration: null,
    lastUpdateCheckMs: 0,
    updateAvailable: false,
    rafId: null
  };

  // DOM Cache
  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => Array.from(document.querySelectorAll(sel));

  const dom = {
    views: {
      sing: $('#view-sing'),
      songs: $('#view-songs'),
      profile: $('#view-profile')
    },
    navBtns: $$('.nav-btn[data-tab]'),
    segBtns: $$('.seg-btn[data-drill-mode]'),
    activeSongPill: $('#active-song-pill'),
    btnClearSong: $('#btn-clear-song'),

    drillBanner: $('#drill-banner'),
    drillTitle: $('#drill-title'),
    drillMetric: $('#drill-metric'),
    drillDesc: $('#drill-desc'),
    drillProgressFill: $('#drill-progress-fill'),

    liveHintBanner: $('#live-hint-banner'),
    recStatusPill: $('#rec-status-pill'),
    spotifySyncPill: $('#spotify-sync-pill'),
    wakeLockIndicator: $('#wakelock-indicator'),
    liveHintText: $('#live-hint-text'),

    pitchCanvas: $('#pitch-canvas'),
    liveNoteBadge: $('#live-note-badge'),
    liveCentsBadge: $('#live-cents-badge'),
    centMeterDot: $('#cent-meter-dot'),
    liveZoneBadge: $('#live-zone-badge'),
    liveStabilityBadge: $('#live-stability-badge'),

    syncLyricsStrip: $('#sync-lyrics-strip'),
    syncLyricCurrent: $('#sync-lyric-current'),
    syncLyricNext: $('#sync-lyric-next'),
    btnToggleLyricsDrawer: $('#btn-toggle-lyrics-drawer'),

    lyricsPanel: $('#lyrics-panel'),
    lyricsSyncHint: $('#lyrics-sync-hint'),
    lyricsScrollList: $('#lyrics-scroll-list'),
    lyricsControlsRow: $('#lyrics-controls-row'),
    btnLyricsPause: $('#btn-lyrics-pause'),
    btnOctaveShift: $('#btn-octave-shift'),
    btnNudgeBack: $('#btn-nudge-back'),
    lyricsClock: $('#lyrics-clock'),
    btnNudgeForward: $('#btn-nudge-forward'),

    btnResetTake: $('#btn-reset-take'),
    btnRecordToggle: $('#btn-record-toggle'),

    songsCountText: $('#songs-count-text'),
    btnFreeSing: $('#btn-free-sing'),
    lrclibResultsSection: $('#lrclib-results-section'),
    lrclibResultsStatus: $('#lrclib-results-status'),
    btnCloseLrclib: $('#btn-close-lrclib'),
    lrclibResultsList: $('#lrclib-results-list'),
    savedSongsLabel: $('#saved-songs-label'),
    savedSongsList: $('#saved-songs-list'),
    playlistFileInput: $('#playlist-file-input'),
    btnImportPlaylist: $('#btn-import-playlist'),
    lrclibSearchForm: $('#lrclib-search-form'),
    lrclibSearchInput: $('#lrclib-search-input'),
    btnSearchLrclib: $('#btn-search-lrclib'),

    profileStatusText: $('#profile-status-text'),
    profileCalBadge: $('#profile-cal-badge'),
    profileRangeLabel: $('#profile-range-label'),
    rangeFill: $('#range-fill'),
    rangePassaggioMark: $('#range-passaggio-mark'),
    profileLowNote: $('#profile-low-note'),
    profilePassaggioNote: $('#profile-passaggio-note'),
    profileHighNote: $('#profile-high-note'),
    btnStartCalibration: $('#btn-start-calibration'),

    spotifyStatusBadge: $('#spotify-status-badge'),
    spotifyClientIdInput: $('#spotify-client-id-input'),
    spotifyRedirectUri: $('#spotify-redirect-uri'),
    btnCopyRedirectUri: $('#btn-copy-redirect-uri'),
    btnSpotifyConnect: $('#btn-spotify-connect'),
    btnSpotifyDisconnect: $('#btn-spotify-disconnect'),
    spotifyOffsetSlider: $('#spotify-offset-slider'),
    spotifyOffsetValue: $('#spotify-offset-value'),

    geminiKeyInput: $('#gemini-key-input'),
    btnToggleKeyVis: $('#btn-toggle-key-vis'),
    geminiModelSelect: $('#gemini-model-select'),
    geminiCustomModelWrap: $('#gemini-custom-model-wrap'),
    geminiCustomModelInput: $('#gemini-custom-model-input'),
    btnSaveGemini: $('#btn-save-gemini'),
    micDeviceSelect: $('#mic-device-select'),
    micDeviceHint: $('#mic-device-hint'),
    btnExportBackup: $('#btn-export-backup'),
    btnImportBackup: $('#btn-import-backup'),
    backupFileInput: $('#backup-file-input'),
    historyCount: $('#history-count'),
    historyList: $('#history-list'),
    btnHistorySelect: $('#btn-history-select'),
    btnHistoryMore: $('#btn-history-more'),
    historySelectBar: $('#history-select-bar'),
    historySelectInfo: $('#history-select-info'),
    btnHistoryAll: $('#btn-history-all'),
    btnHistoryCancel: $('#btn-history-cancel'),
    btnHistoryDelete: $('#btn-history-delete'),

    calModal: $('#calibration-modal'),
    calStepBadge: $('#cal-step-badge'),
    btnCalSkip: $('#btn-cal-skip'),
    calTitle: $('#cal-title'),
    calInstruction: $('#cal-instruction'),
    calLiveNote: $('#cal-live-note'),
    calLiveHz: $('#cal-live-hz'),
    calProgressFill: $('#cal-progress-fill'),
    calStatusHint: $('#cal-status-hint'),
    calDots: $$('[data-cal-dot]'),
    btnCalAction: $('#btn-cal-action'),

    takeModal: $('#take-modal'),
    takeModeBadge: $('#take-mode-badge'),
    btnTakeClose: $('#btn-take-close'),
    takeSongSubtitle: $('#take-song-subtitle'),
    takeAudioPlayer: $('#take-audio-player'),
    takeAudioEmpty: $('#take-audio-empty'),
    takeStabilityVal: $('#take-stability-val'),
    takeRangeVal: $('#take-range-val'),
    takeSagVal: $('#take-sag-val'),
    btnAskAi: $('#btn-ask-ai'),
    takeAiError: $('#take-ai-error'),
    takeAiErrorText: $('#take-ai-error-text'),
    btnAiGotoProfile: $('#btn-ai-goto-profile'),
    takeAiResult: $('#take-ai-result'),
    aiSummaryText: $('#ai-summary-text'),
    aiScoreBadge: $('#ai-score-badge'),
    aiStrengthsList: $('#ai-strengths-list'),
    aiImprovementsList: $('#ai-improvements-list'),
    aiExerciseText: $('#ai-exercise-text'),
    btnTakeDismiss: $('#btn-take-dismiss'),
    btnTakeRetry: $('#btn-take-retry'),
    btnTakeDelete: $('#btn-take-delete'),
    takeNotSaved: $('#take-not-saved'),

    historyDetailModal: $('#history-detail-modal'),
    btnHistClose: $('#btn-hist-close'),
    histSubtitle: $('#hist-subtitle'),
    histBody: $('#hist-body'),

    updateBar: $('#update-bar'),
    btnUpdateReload: $('#btn-update-reload'),
    appVersion: $('#app-version'),
    btnCheckUpdate: $('#btn-check-update'),
    updateStatus: $('#update-status'),

    toast: $('#toast'),
    toastText: $('#toast-text'),
    btnToastUndo: $('#btn-toast-undo')
  };

  function hideToast() {
    clearTimeout(state.toastTimer);
    state.toastAction = null;
    dom.toast.classList.remove('is-visible');
    dom.toast.hidden = true;
  }

  /** Mit undo erscheint zusätzlich der Button „Rückgängig“. */
  function showToast(msg, ms = 2800, undo = null) {
    if (!dom.toast) return;
    state.toastAction = undo;
    dom.btnToastUndo.hidden = !undo;
    dom.toast.hidden = false;
    dom.toastText.textContent = msg;
    dom.toast.classList.add('is-visible');
    // Der gedrückte Lösch-Button ist verschwunden: Fokus für Screenreader und Tastatur weitergeben
    if (undo) dom.btnToastUndo.focus();
    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(hideToast, ms);
  }

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  // ─── Navigation & Tabs ────────────────────────────────────────────────────

  function switchTab(tabName) {
    if (!dom.views[tabName]) return;
    if (tabName !== state.activeTab) finishActiveRecording();
    if (state.selectedSessionIds) setHistorySelection(null);
    state.activeTab = tabName;
    for (const [key, view] of Object.entries(dom.views)) {
      if (!view) continue;
      const active = key === tabName;
      view.hidden = !active;
      view.classList.toggle('active', active);
    }
    for (const btn of dom.navBtns) {
      const active = btn.dataset.tab === tabName;
      btn.classList.toggle('active', active);
      if (active) {
        btn.setAttribute('aria-current', 'page');
      } else {
        btn.removeAttribute('aria-current');
      }
      btn.setAttribute('aria-selected', String(active));
    }
    if (tabName === 'sing') {
      resizeCanvas();
    } else if (tabName === 'profile') {
      renderProfileView();
      renderHistory();
    } else if (tabName === 'songs') {
      renderSavedSongs();
    }
    syncSpotifyPollingState();
  }

  // ─── Wake Lock ────────────────────────────────────────────────────────────

  async function acquireWakeLock() {
    if (!('wakeLock' in navigator)) return;
    try {
      state.wakeLock = await navigator.wakeLock.request('screen');
      if (dom.wakeLockIndicator) {
        dom.wakeLockIndicator.hidden = false;
      }
      state.wakeLock.addEventListener('release', () => {
        state.wakeLock = null;
        if (dom.wakeLockIndicator) dom.wakeLockIndicator.hidden = true;
      });
    } catch {
      // Display-WakeLock optional auf Desktop/eingeschränkten Geräten
    }
  }

  async function releaseWakeLock() {
    try {
      if (state.wakeLock) {
        await state.wakeLock.release();
        state.wakeLock = null;
      }
    } catch {
      // Ignorieren
    }
    if (dom.wakeLockIndicator) dom.wakeLockIndicator.hidden = true;
  }

  // ─── Audio-Pipeline (Strict: resume() vor getUserMedia(), nur auf Klick) ───

  function getStoredMicDeviceId() {
    try {
      return localStorage.getItem(LS_MIC_DEVICE_ID) || MIC_AUTO_VALUE;
    } catch {
      return MIC_AUTO_VALUE;
    }
  }

  async function listAudioInputs() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return [];
    try {
      const all = await navigator.mediaDevices.enumerateDevices();
      return all.filter((d) => d.kind === 'audioinput');
    } catch {
      return [];
    }
  }

  /**
   * Öffnet den Mikrofon-Stream. WICHTIG: echoCancellation strikt false – sonst schaltet Android
   * in den VoIP-Modus und wirft Spotify von den Bluetooth-Kopfhörern auf den Handy-Lautsprecher.
   */
  async function openMicStream(deviceId) {
    const audio = {
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false
    };
    if (deviceId) audio.deviceId = { exact: deviceId };
    try {
      return await navigator.mediaDevices.getUserMedia({ audio });
    } catch (err) {
      if (err.name !== 'NotAllowedError') throw err;
      throw new Error(
        'Mikrofon ist nicht erlaubt. Öffne Chrome → Einstellungen → Website-Einstellungen → Mikrofon und lass diese Seite zu.'
      );
    }
  }

  async function acquireMicStream() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error('Mikrofon-Zugriff wird in diesem Browser nicht unterstützt.');
    }
    const storedId = getStoredMicDeviceId();

    let targetId = pickPreferredMicDevice(await listAudioInputs(), storedId);
    let stream;
    try {
      stream = await openMicStream(targetId);
    } catch (err) {
      if (targetId && (err.name === 'OverconstrainedError' || err.name === 'NotFoundError')) {
        targetId = null;
        stream = await openMicStream(null);
      } else {
        throw err;
      }
    }

    // Nach Berechtigung sind Geräte-Labels verfügbar → ggf. auf internes Mikrofon umschalten.
    const devices = await listAudioInputs();
    const activeId = stream.getAudioTracks()[0]?.getSettings?.().deviceId || null;
    const wantedId = pickPreferredMicDevice(devices, storedId);
    if (wantedId && wantedId !== activeId) {
      try {
        const better = await openMicStream(wantedId);
        stream.getTracks().forEach((t) => t.stop());
        stream = better;
      } catch {
        // Beim bereits geöffneten Stream bleiben
      }
    }

    refreshMicDeviceList(devices);
    return stream;
  }

  async function ensureAudioPipeline() {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) {
      throw new Error('Dieser Browser unterstützt keine Web Audio API.');
    }
    if (!state.audioCtx || state.audioCtx.state === 'closed') {
      state.audioCtx = new AudioCtx({ latencyHint: 'interactive' });
    }
    const ctx = state.audioCtx;
    if (ctx.state === 'suspended') {
      await ctx.resume();
    }

    if (!state.micStream || state.micStream.getAudioTracks().every((t) => t.readyState === 'ended')) {
      const stream = await acquireMicStream();
      if (state.audioCtx !== ctx) {
        // Während der Mikrofon-Freigabe abgebrochen (Tab-Wechsel, App im Hintergrund)
        stream.getTracks().forEach((t) => t.stop());
        throw new Error('Mikrofon-Start abgebrochen.');
      }
      state.micStream = stream;
    }

    if (!state.workletNode) {
      await ctx.audioWorklet.addModule('./dsp-worklet.js');
      if (state.audioCtx !== ctx) throw new Error('Mikrofon-Start abgebrochen.');
      state.workletNode = new AudioWorkletNode(state.audioCtx, 'vocal-dsp-processor');
      state.workletNode.port.onmessage = (event) => handleDspFrame(event.data);

      state.micSource = state.audioCtx.createMediaStreamSource(state.micStream);
      state.silentGain = state.audioCtx.createGain();
      state.silentGain.gain.value = 0;

      state.micSource.connect(state.workletNode);
      state.workletNode.connect(state.silentGain);
      state.silentGain.connect(state.audioCtx.destination);
    }

    return state.audioCtx;
  }

  /** Gibt das Mikrofon hart frei (Tracks stoppen, Worklet trennen, AudioContext schließen). */
  function stopMicPipeline() {
    const stream = state.micStream;
    const ctx = state.audioCtx;
    const node = state.workletNode;
    const source = state.micSource;
    const gain = state.silentGain;

    state.micStream = null;
    state.micSource = null;
    state.workletNode = null;
    state.silentGain = null;
    state.audioCtx = null;
    state.smoother.reset();
    state.calCollecting = false;

    if (stream) {
      try {
        stream.getTracks().forEach((t) => t.stop());
      } catch {
        // Ignorieren
      }
    }
    if (node) {
      try {
        node.port.onmessage = null;
        node.disconnect();
      } catch {
        // Ignorieren
      }
    }
    for (const n of [source, gain]) {
      if (n) {
        try {
          n.disconnect();
        } catch {
          // Ignorieren
        }
      }
    }
    if (ctx && ctx.state !== 'closed') {
      ctx.close().catch(() => {});
    }
  }

  function refreshMicDeviceList(devices) {
    const select = dom.micDeviceSelect;
    if (!select) return;
    const stored = getStoredMicDeviceId();
    const inputs = (devices || []).filter((d) => d.deviceId && d.deviceId !== 'communications');
    const options = [
      `<option value="${MIC_AUTO_VALUE}">Automatisch – internes Mikrofon bevorzugen</option>`
    ];
    inputs.forEach((d, i) => {
      const label = d.label || `Mikrofon ${i + 1}`;
      options.push(`<option value="${escapeHtml(d.deviceId)}">${escapeHtml(label)}</option>`);
    });
    if (stored !== MIC_AUTO_VALUE && !inputs.some((d) => d.deviceId === stored)) {
      options.push(`<option value="${escapeHtml(stored)}">Gespeichertes Mikrofon (nicht verbunden)</option>`);
    }
    select.innerHTML = options.join('');
    select.value = stored;
    if (select.value !== stored) select.value = MIC_AUTO_VALUE;
    if (dom.micDeviceHint) {
      dom.micDeviceHint.textContent = inputs.some((d) => d.label)
        ? '„Automatisch“ lässt Bluetooth-Kopfhörer in Stereo – dein Handy-Mikrofon nimmt auf.'
        : 'Die Namen der Mikrofone erscheinen nach der ersten Aufnahme.';
    }
  }

  async function initMicDeviceUI() {
    refreshMicDeviceList(await listAudioInputs());
  }

  function pickRecorderMimeType() {
    if (typeof MediaRecorder === 'undefined') return '';
    const candidates = [
      'audio/webm;codecs=opus',
      'audio/webm',
      'audio/mp4',
      'audio/ogg;codecs=opus'
    ];
    for (const mime of candidates) {
      if (typeof MediaRecorder.isTypeSupported === 'function' && MediaRecorder.isTypeSupported(mime)) {
        return mime;
      }
    }
    return '';
  }

  // ─── DSP Frame Handling ───────────────────────────────────────────────────

  function handleDspFrame(frame) {
    if (!frame) return;
    const now = performance.now();
    const rawMidi = Number.isFinite(frame.midi) ? frame.midi : hzToMidi(frame.f0);
    const voiced = Boolean(frame.voiced) && Number.isFinite(rawMidi);

    let smoothedMidi = rawMidi;
    if (voiced) smoothedMidi = state.smoother.push(rawMidi, now).midi;
    else state.smoother.markGap();

    const frameWithTs = {
      voiced,
      f0: frame.f0,
      midi: voiced ? smoothedMidi : null,
      rawMidi,
      nearestMidi: frame.nearestMidi,
      cents: frame.cents || 0,
      clarity: frame.clarity || 0,
      dbfs: frame.dbfs ?? -80,
      timestamp: now
    };

    state.latestPitch = frameWithTs;

    if (state.calActive) {
      handleCalibrationFrame(frameWithTs);
      return;
    }

    if (!state.isRecording) return;

    state.analyzer.pushFrame(frameWithTs);

    if (voiced) {
      const zoneInfo = classifyVocalZone(smoothedMidi, state.profile);
      let inHoldBand = false;

      if (state.drillMode === 'hold') {
        const holdRes = state.holdDrill.pushFrame(frameWithTs);
        inHoldBand = holdRes.inRange;
      } else if (state.drillMode === 'slide') {
        state.slideDrill.pushFrame(frameWithTs, state.profile);
      }

      const songClock = getActiveSongClock(now);
      state.pitchTrail.push({
        ts: now,
        midi: rawMidi,
        zone: zoneInfo.zone,
        inHoldBand,
        songTimeSec: songClock.timeSec
      });
    } else {
      if (state.drillMode === 'hold') {
        state.holdDrill.pushFrame(frameWithTs);
      } else if (state.drillMode === 'slide') {
        state.slideDrill.pushFrame(frameWithTs, state.profile);
      }
      const last = state.pitchTrail[state.pitchTrail.length - 1];
      if (!last || !last.break) {
        state.pitchTrail.push({ ts: now, break: true });
      }
    }

    const cutoff = now - 8000;
    while (state.pitchTrail.length > 0 && state.pitchTrail[0].ts < cutoff) {
      state.pitchTrail.shift();
    }

    updateLiveTelemetryUI(frameWithTs);
  }

  function updateLiveTelemetryUI(frame) {
    const now = performance.now();
    const summary = state.analyzer.getSummary(now);
    const hint = state.analyzer.getLiveBannerHint(now);

    if (dom.liveHintBanner) {
      dom.liveHintBanner.dataset.severity = hint.severity;
    }
    if (dom.liveHintText) {
      if (!state.isRecording && !state.profile.calibrated) {
        dom.liveHintText.textContent =
          'Unkalibriert (Bariton-Standard A2–G4 aktiv). Für exakte Stimmanpassung unter „Profil & KI“ kalibrieren.';
      } else {
        dom.liveHintText.textContent = hint.text;
      }
    }
    if (dom.liveStabilityBadge) {
      dom.liveStabilityBadge.textContent = summary.voicedFrames > 0
        ? `Stabilität ${formatStability(summary.stabilityPct)}`
        : 'Stabilität –';
    }

    if (frame && frame.voiced && Number.isFinite(frame.midi)) {
      const withTargets = hasTargetNotes() && state.drillMode === 'sing';
      let activeTarget = null;
      if (withTargets) {
        const clock = getActiveSongClock(now);
        activeTarget = findActiveTargetNote(
          state.activeSong.notes,
          clock.timeSec,
          state.octaveShift,
          0.1
        );
      }

      state.lastVoicedUiTs = now;
      state.displayNote = activeTarget ? null : pickDisplayNote(frame.midi, state.displayNote);
      const note = midiToNoteName(activeTarget ? activeTarget.targetMidi : state.displayNote);

      let cents = activeTarget ? 0 : Math.round((frame.midi - state.displayNote) * 100);
      let arrowSuffix = '';
      let accuracyState = Math.abs(cents) <= 35 ? 'good' : Math.abs(cents) <= 70 ? 'warn' : 'far';

      if (activeTarget) {
        const evalRes = evaluatePitchAgainstTarget(frame.midi, activeTarget.targetMidi);
        cents = evalRes.centsDiff;
        arrowSuffix = evalRes.arrow ? ` ${evalRes.arrow}` : '';
        accuracyState = evalRes.status === 'good' ? 'good' : evalRes.status === 'warn' ? 'warn' : 'far';
      }

      const sign = cents > 0 ? '+' : '';
      const zone = classifyVocalZone(frame.midi, state.profile);

      if (dom.liveNoteBadge) dom.liveNoteBadge.textContent = note;
      if (dom.liveCentsBadge) dom.liveCentsBadge.textContent = `${sign}${cents} ct${arrowSuffix}`;
      if (dom.centMeterDot) {
        const clamped = Math.max(-50, Math.min(50, cents));
        const pct = 50 + clamped;
        dom.centMeterDot.style.left = `${pct}%`;
        dom.centMeterDot.dataset.accuracy = accuracyState;
      }
      if (dom.liveZoneBadge) {
        dom.liveZoneBadge.dataset.zone = state.profile.calibrated ? zone.zone : 'none';
        dom.liveZoneBadge.textContent = state.profile.calibrated ? zone.label : 'Unkalibriert · A2–G4';
      }
    } else if (!frame || now - state.lastVoicedUiTs > HOLD_MS) {
      state.displayNote = null;
      if (dom.liveNoteBadge) dom.liveNoteBadge.textContent = '--';
      if (dom.liveCentsBadge) dom.liveCentsBadge.textContent = '-- ct';
      if (dom.centMeterDot) {
        dom.centMeterDot.style.left = '50%';
        dom.centMeterDot.dataset.accuracy = 'idle';
      }
      if (dom.liveZoneBadge) {
        dom.liveZoneBadge.dataset.zone = 'none';
        dom.liveZoneBadge.textContent = state.profile.calibrated ? '—' : 'Unkalibriert · A2–G4';
      }
    }

    updateDrillUI();
  }

  // ─── Drills UI ────────────────────────────────────────────────────────────

  function setDrillMode(mode) {
    state.drillMode = mode;
    for (const btn of dom.segBtns) {
      const active = btn.dataset.drillMode === mode;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', String(active));
    }

    state.holdDrill.reset();
    state.slideDrill.reset();

    const withTargets = hasTargetNotes();
    const hasTimedLyrics = state.activeLyrics.some((l) => Number.isFinite(l.timeSec));

    if (dom.drillBanner) {
      dom.drillBanner.hidden = mode === 'sing';
    }
    if (dom.syncLyricsStrip) {
      dom.syncLyricsStrip.hidden = mode !== 'sing' || !withTargets;
    }
    if (dom.lyricsPanel) {
      dom.lyricsPanel.hidden =
        mode !== 'sing' ||
        !state.activeSong ||
        (withTargets && !state.lyricsDrawerOpen);
    }
    if (dom.lyricsControlsRow) {
      dom.lyricsControlsRow.hidden =
        mode !== 'sing' ||
        !state.activeSong ||
        (!hasTimedLyrics && !withTargets);
    }
    updateOctaveButtonUI();

    if (mode === 'hold') {
      if (dom.drillTitle) dom.drillTitle.textContent = 'Halteton-Challenge (5 s)';
      if (dom.drillDesc) {
        dom.drillDesc.textContent = 'Singe einen bequemen Ton und halte ihn 5 Sekunden ruhig innerhalb von ±15 Cent.';
      }
    } else if (mode === 'slide') {
      if (dom.drillTitle) dom.drillTitle.textContent = 'Übergangs-Slide (Passaggio)';
      if (dom.drillDesc) {
        dom.drillDesc.textContent = state.profile.calibrated
          ? `Gleite langsam auf „Ng“ oder „Uh“ von ${midiToNoteName(state.profile.lowMidi)} über ${midiToNoteName(state.profile.passaggioMidi)} in die Höhe.`
          : 'Gleite langsam und ohne Bruch von einem tiefen Ton mindestens eine Oktave nach oben.';
      }
    }
    updateDrillUI();
  }

  function updateDrillUI() {
    if (state.drillMode === 'hold') {
      const st = state.holdDrill.getState();
      if (dom.drillMetric) {
        dom.drillMetric.textContent = st.completed
          ? `Geschafft! (${st.completions}×)`
          : `${(st.heldMs / 1000).toFixed(1)} / 5.0 s${st.targetMidi !== null ? ` · Ziel ${st.targetNote}` : ''}${st.completions > 0 ? ` · ${st.completions}× geschafft` : ''}`;
      }
      if (dom.drillProgressFill) {
        dom.drillProgressFill.style.width = `${st.progressPct}%`;
      }
      if (st.completed && dom.liveHintBanner && dom.liveHintText) {
        dom.liveHintBanner.dataset.severity = 'good';
        dom.liveHintText.textContent = `Stark! Ton${st.targetMidi !== null ? ` ${st.targetNote}` : ''} sauber 5 Sekunden ohne Absacken gehalten.`;
      }
    } else if (state.drillMode === 'slide') {
      const st = state.slideDrill.getState();
      const stageLabel = st.completed
        ? 'Slide geschafft!'
        : st.reachedPassaggio
          ? 'Weiter in die Höhe gleiten…'
          : st.reachedLow
            ? 'Durch das Passaggio gleiten…'
            : 'Unten ansetzen…';
      if (dom.drillMetric) dom.drillMetric.textContent = stageLabel;
      if (dom.drillProgressFill) dom.drillProgressFill.style.width = `${st.progressPct}%`;
      if (st.completed && dom.liveHintBanner && dom.liveHintText) {
        dom.liveHintBanner.dataset.severity = 'good';
        dom.liveHintText.textContent = 'Sauberer Übergangs-Slide ohne Registerbruch geschafft!';
      }
    }
  }

  // ─── Recording Start / Stop / Reset ───────────────────────────────────────

  async function startRecording() {
    if (state.isRecording || state.micBusy) return;
    state.micBusy = true;
    renderUpdateBar();
    try {
      await ensureAudioPipeline();
      await acquireWakeLock();
      if (!state.micStream) throw new Error('Mikrofon-Start abgebrochen.');

      state.analyzer.reset();
      state.holdDrill.reset();
      state.slideDrill.reset();
      state.pitchTrail = [];
      state.recordedChunks = [];
      state.recordedBlob = null;
      if (state.recordedUrl) {
        URL.revokeObjectURL(state.recordedUrl);
        state.recordedUrl = null;
      }

      const mimeType = pickRecorderMimeType();
      state.recordedMimeType = mimeType || 'audio/webm';
      if (typeof MediaRecorder !== 'undefined') {
        const opts = mimeType ? { mimeType } : undefined;
        state.mediaRecorder = new MediaRecorder(state.micStream, opts);
        state.mediaRecorder.ondataavailable = (ev) => {
          if (ev.data && ev.data.size > 0) {
            state.recordedChunks.push(ev.data);
          }
        };
        state.mediaRecorder.start(250);
      }

      state.isRecording = true;
      state.recStartWallMs = performance.now();

      if (dom.recStatusPill) {
        dom.recStatusPill.textContent = 'Aufnahme läuft';
        dom.recStatusPill.classList.add('status-recording');
      }
      if (dom.btnRecordToggle) {
        dom.btnRecordToggle.classList.add('is-recording');
        dom.btnRecordToggle.textContent = 'Stopp & Auswerten · 0:00';
      }
      if (dom.liveHintBanner && dom.liveHintText) {
        dom.liveHintBanner.dataset.severity = 'neutral';
        dom.liveHintText.textContent = state.activeSong
          ? 'Aufnahme aktiv – tippe auf deine aktuelle Textzeile, um die Lyrics zu starten.'
          : 'Aufnahme aktiv – singe frei, die Kurve zeigt dir jede Schwankung.';
      }
    } catch (err) {
      console.error(err);
      stopMicPipeline();
      await releaseWakeLock();
      showToast(err.message || 'Mikrofon konnte nicht gestartet werden.', 7000);
    } finally {
      state.micBusy = false;
      renderUpdateBar();
    }
  }

  /** Vor Tab-Wechsel und Kalibrierung: laufenden Take auswerten bzw. einen Mikrofon-Start abbrechen. */
  async function finishActiveRecording() {
    if (state.isRecording) await stopRecordingAndEvaluate();
    else if (state.micBusy) stopMicPipeline();
  }

  async function stopRecordingAndEvaluate() {
    if (!state.isRecording || state.micBusy) return;
    state.micBusy = true;
    try {
      await evaluateTake();
    } finally {
      state.micBusy = false;
      renderUpdateBar();
    }
  }

  async function evaluateTake() {
    state.isRecording = false;
    state.lyricsPlaying = false;
    state.lyricsPaused = false;
    await releaseWakeLock();

    if (dom.recStatusPill) {
      dom.recStatusPill.textContent = 'Bereit';
      dom.recStatusPill.classList.remove('status-recording');
    }
    if (dom.btnRecordToggle) {
      dom.btnRecordToggle.classList.remove('is-recording');
      dom.btnRecordToggle.textContent = 'Aufnehmen & Singen';
    }

    const now = performance.now();
    const summary = state.analyzer.getSummary(now);
    const rejectReason = takeRejectReason(now - state.recStartWallMs, summary.voicedFrames);
    if (summary.durationSec === 0 && state.recStartWallMs > 0) {
      summary.durationSec = Math.max(1, Math.round((now - state.recStartWallMs) / 1000));
    }
    state.currentTakeSummary = summary;

    let blob = null;
    if (state.mediaRecorder && state.mediaRecorder.state !== 'inactive') {
      blob = await new Promise((resolve) => {
        state.mediaRecorder.onstop = () => {
          const finalType = state.mediaRecorder.mimeType || state.recordedMimeType || 'audio/webm';
          resolve(new Blob(state.recordedChunks, { type: finalType }));
        };
        state.mediaRecorder.stop();
      });
    } else if (state.recordedChunks.length > 0) {
      blob = new Blob(state.recordedChunks, { type: state.recordedMimeType || 'audio/webm' });
    }
    state.recordedBlob = blob && blob.size > 0 ? blob : null;
    stopMicPipeline();

    const modeLabels = {
      sing: state.activeSong ? 'Song-Take' : 'Freier Take',
      hold: 'Halteton-Challenge',
      slide: 'Übergangs-Slide'
    };

    state.currentTakeSessionId = null;
    if (!rejectReason) {
      try {
        const saved = await saveTakeSession({
          songId: state.activeSong?.id || null,
          songTitle: state.activeSong?.title || 'Freier Gesang',
          songArtist: state.activeSong?.artist || '',
          modeLabel: modeLabels[state.drillMode] || 'Gesangs-Take',
          durationSec: summary.durationSec,
          stabilityPct: summary.stabilityPct,
          minNote: summary.minNote,
          maxNote: summary.maxNote,
          rangeText: summary.rangeText,
          saggingPhrases: summary.saggingPhrases,
          aiScore: null,
          aiFeedback: null
        });
        state.currentTakeSessionId = saved.id;
        await refreshHistory();
      } catch (err) {
        console.warn('Take-Speicherung fehlgeschlagen:', err);
      }
    }

    if (dom.btnTakeDelete) dom.btnTakeDelete.hidden = !state.currentTakeSessionId;
    if (dom.takeNotSaved) {
      dom.takeNotSaved.hidden = Boolean(state.currentTakeSessionId);
      dom.takeNotSaved.textContent = `Nicht gespeichert (${rejectReason || 'Fehler beim Speichern'})`;
    }
    openTakeModal(summary, modeLabels[state.drillMode] || 'Gesangs-Take');
  }

  function resetCurrentTake() {
    if (state.isRecording) {
      showToast('Bitte stoppe zuerst die laufende Aufnahme.');
      return;
    }
    state.analyzer.reset();
    state.holdDrill.reset();
    state.slideDrill.reset();
    state.pitchTrail = [];
    state.smoother.reset();
    state.lyricsPlaying = false;
    state.lyricsPaused = false;
    state.lyricsAnchorSongSec = 0;
    state.activeLyricIndex = -1;
    if (dom.lyricsClock) dom.lyricsClock.textContent = '0:00';
    renderLyricsList();
    updateLyricsControlsUI();
    updateLiveTelemetryUI(null);
    showToast('Ansicht zurückgesetzt.');
  }

  // ─── Pitch Canvas Renderer ────────────────────────────────────────────────

  function resizeCanvas() {
    const canvas = dom.pitchCanvas;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.round(rect.width * dpr);
    canvas.height = Math.round(rect.height * dpr);
  }

  function midiToCanvasY(midi, height, minMidi, maxMidi) {
    const norm = (midi - minMidi) / Math.max(1, maxMidi - minMidi);
    return height - norm * height;
  }

  function fillRoundedRect(ctx, x, y, width, height, radius) {
    const r = Math.min(radius, height * 0.5, width * 0.5);
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + width, y, x + width, y + height, r);
    ctx.arcTo(x + width, y + height, x, y + height, r);
    ctx.arcTo(x, y + height, x, y, r);
    ctx.arcTo(x, y, x + width, y, r);
    ctx.closePath();
    ctx.fill();
  }

  function renderLoop() {
    const now = performance.now();

    if (state.isRecording && dom.btnRecordToggle) {
      const elapsedSec = (now - state.recStartWallMs) / 1000;
      dom.btnRecordToggle.textContent = `Stopp & Auswerten · ${formatClock(elapsedSec)}`;
    }

    const clock = getActiveSongClock(now);
    if (clock.playing || (clock.source === 'spotify' && state.activeSong)) {
      if (dom.lyricsClock) dom.lyricsClock.textContent = formatClock(clock.timeSec);
      if (state.activeLyrics.length > 0) {
        syncActiveLyricToTime(clock.timeSec);
      }
      updateSyncLyricsUI(clock.timeSec);
    }

    drawPitchCanvas(now, clock);
    state.rafId = requestAnimationFrame(renderLoop);
  }

  function drawPitchCanvas(now, clock = getActiveSongClock(now)) {
    const canvas = dom.pitchCanvas;
    if (!canvas || state.activeTab !== 'sing') return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const w = canvas.width;
    const h = canvas.height;
    if (w === 0 || h === 0) return;

    const withTargets = hasTargetNotes() && state.drillMode === 'sing';
    const songTime = clock.timeSec;
    const pastSec = 1.5;
    const futureSec = 4.5;
    const totalSpanSec = pastSec + futureSec; // 6.0 s -> nowX bei 25% Breite

    // Stabile Y-Achse: 10.-90. Perzentil (16-18 Halbtöne) inkl. aktivem Oktav-Shift + träger, zeitbasierter Lerp
    let desiredMin = state.profile.lowMidi - 1;
    let desiredMax = state.profile.highMidi + 1;
    if (withTargets) {
      const bounds = computePercentileViewportBounds(
        state.activeSong.notes,
        state.octaveShift,
        state.profile.lowMidi,
        state.profile.highMidi
      );
      desiredMin = bounds.minMidi;
      desiredMax = bounds.maxMidi;
      state.freeViewCenter = null;
    } else {
      if (state.freeViewCenter === null) {
        state.freeViewCenter = state.profile.calibrated
          ? state.profile.passaggioMidi
          : (state.profile.lowMidi + state.profile.highMidi) / 2;
      }
      if (state.latestPitch?.voiced) {
        state.freeViewCenter = followViewportCenter(state.latestPitch.midi, state.freeViewCenter);
      }
      desiredMin = state.freeViewCenter - 9;
      desiredMax = state.freeViewCenter + 9;
    }

    // Zeitbasiert: 4 % pro 1/60 s, unabhängig von der Bildwiederholrate
    const lerp = 1 - Math.pow(0.96, (now - state.lastDrawTs) / (1000 / 60));
    state.lastDrawTs = now;
    state.viewportMinMidi += (desiredMin - state.viewportMinMidi) * lerp;
    state.viewportMaxMidi += (desiredMax - state.viewportMaxMidi) * lerp;

    const minMidi = state.viewportMinMidi;
    const maxMidi = state.viewportMaxMidi;

    // Pure OLED black
    ctx.fillStyle = '#000000';
    ctx.fillRect(0, 0, w, h);

    // Subtile Passaggio-Zone (wenn kalibriert)
    if (state.profile.calibrated && Number.isFinite(state.profile.passaggioMidi)) {
      const yTop = midiToCanvasY(state.profile.passaggioMidi + 2, h, minMidi, maxMidi);
      const yBottom = midiToCanvasY(state.profile.passaggioMidi - 2, h, minMidi, maxMidi);
      ctx.fillStyle = 'rgba(6, 182, 212, 0.06)';
      ctx.fillRect(0, yTop, w, Math.max(2, yBottom - yTop));
    }

    // Halbton-Raster
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const startInt = Math.floor(minMidi);
    const endInt = Math.ceil(maxMidi);
    ctx.font = `${Math.round(10 * dpr)}px system-ui, sans-serif`;
    ctx.textBaseline = 'middle';

    for (let m = startInt; m <= endInt; m++) {
      const y = midiToCanvasY(m, h, minMidi, maxMidi);
      const pitchClass = ((m % 12) + 12) % 12;
      const isC = pitchClass === 0;
      const isNatural = [0, 2, 4, 5, 7, 9, 11].includes(pitchClass);

      ctx.strokeStyle = isC ? '#27272A' : isNatural ? '#161618' : '#0E0E10';
      ctx.lineWidth = isC ? 1.5 * dpr : 1 * dpr;
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(w, y);
      ctx.stroke();

      if (isC || pitchClass === 7) {
        ctx.fillStyle = '#52525B';
        ctx.fillText(midiToNoteName(m), 8 * dpr, y);
      }
    }

    // Halteton-Zielband (±15 ct) im Drill-Modus
    if (state.drillMode === 'hold') {
      const st = state.holdDrill.getState();
      if (st.targetMidi !== null) {
        const yBandTop = midiToCanvasY(st.targetMidi + 0.15, h, minMidi, maxMidi);
        const yBandBot = midiToCanvasY(st.targetMidi - 0.15, h, minMidi, maxMidi);
        const yCenter = midiToCanvasY(st.targetMidi, h, minMidi, maxMidi);

        ctx.fillStyle = st.inRange ? 'rgba(16, 185, 129, 0.16)' : 'rgba(245, 158, 11, 0.12)';
        ctx.fillRect(0, yBandTop, w, Math.max(4 * dpr, yBandBot - yBandTop));

        ctx.strokeStyle = st.inRange ? '#10B981' : '#F59E0B';
        ctx.lineWidth = 1.5 * dpr;
        ctx.setLineDash([6 * dpr, 6 * dpr]);
        ctx.beginPath();
        ctx.moveTo(0, yCenter);
        ctx.lineTo(w, yCenter);
        ctx.stroke();
        ctx.setLineDash([]);
      }
    }

    // Feste vertikale "Jetzt"-Linie und vorauslaufende Ziel-Balken im Ziel-Balken-Modus
    const nowX = w * 0.25;
    const pxPerSec = w / totalSpanSec;
    let liveTargetEval = null;

    if (withTargets) {
      const barH = Math.max(10 * dpr, (h / Math.max(12, maxMidi - minMidi)) * 0.72);
      const isLiveVoice = Boolean(state.latestPitch?.voiced && now - state.latestPitch.timestamp < 220);

      for (const note of state.activeSong.notes) {
        const startSec = note[0];
        const endSec = note[1];
        if (endSec < songTime - pastSec - 0.1) continue;
        if (startSec > songTime + futureSec + 0.1) break;

        const targetMidi = note[2] + state.octaveShift;
        const x1 = nowX + (startSec - songTime) * pxPerSec;
        const x2 = nowX + (endSec - songTime) * pxPerSec;
        const barW = Math.max(4 * dpr, x2 - x1);
        const yCenter = midiToCanvasY(targetMidi, h, minMidi, maxMidi);
        const yTop = yCenter - barH * 0.5;
        const isCurrentNote = songTime >= startSec - 0.08 && songTime <= endSec + 0.08;
        const isPast = endSec < songTime - 0.08;

        let fillCol = 'rgba(24, 34, 38, 0.92)';
        let strokeCol = '#2E3A40';

        if (isPast) {
          fillCol = 'rgba(20, 20, 22, 0.75)';
          strokeCol = '#27272A';
        } else if (isCurrentNote) {
          if (isLiveVoice) {
            liveTargetEval = evaluatePitchAgainstTarget(state.latestPitch.midi, targetMidi);
            fillCol = liveTargetEval.status === 'good'
              ? 'rgba(16, 185, 129, 0.28)'
              : liveTargetEval.status === 'warn'
                ? 'rgba(245, 158, 11, 0.24)'
                : 'rgba(239, 68, 68, 0.24)';
            strokeCol = liveTargetEval.color;
          } else {
            fillCol = 'rgba(6, 182, 212, 0.22)';
            strokeCol = '#06B6D4';
          }
        }

        ctx.fillStyle = fillCol;
        fillRoundedRect(ctx, x1, yTop, barW, barH, 4 * dpr);
        ctx.strokeStyle = strokeCol;
        ctx.lineWidth = isCurrentNote ? 2 * dpr : 1.2 * dpr;
        ctx.stroke();

        if (barW > 24 * dpr) {
          ctx.fillStyle = isCurrentNote ? '#F5F5F5' : '#A3A3A3';
          ctx.font = `600 ${Math.round(9.5 * dpr)}px system-ui, sans-serif`;
          ctx.fillText(midiToNoteName(targetMidi), Math.max(4 * dpr, x1 + 6 * dpr), yCenter);
        }
      }

      // Vertikale "Jetzt"-Linie bei 25 % Breite
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.42)';
      ctx.lineWidth = 1.5 * dpr;
      ctx.beginPath();
      ctx.moveTo(nowX, 0);
      ctx.lineTo(nowX, h);
      ctx.stroke();

      ctx.fillStyle = 'rgba(255, 255, 255, 0.6)';
      ctx.font = `600 ${Math.round(9.5 * dpr)}px system-ui, sans-serif`;
      ctx.fillText('Jetzt', nowX + 5 * dpr, h - 10 * dpr);
    }

    // Live-Pitch-Kurve: geglättet wie die Live-Anzeige (PitchSmoother), abgerundete Leuchtspur (lineWidth = 4) + Bezier-Glättung
    const trailWindowMs = withTargets ? pastSec * 1000 : 5500;
    const rightMargin = withTargets ? nowX : w * 0.86;
    const { segments, bridges, latestRendered } = buildPitchRenderModel(
      state.pitchTrail,
      now,
      trailWindowMs
    );

    const toCanvasPt = (pt) => {
      const ageSec = (now - pt.ts) / 1000;
      const x = withTargets
        ? nowX - ageSec * pxPerSec
        : rightMargin - ((now - pt.ts) / trailWindowMs) * rightMargin;
      return {
        x,
        y: midiToCanvasY(pt.midi, h, minMidi, maxMidi),
        midi: pt.midi,
        zone: pt.zone,
        inHoldBand: pt.inHoldBand,
        songTimeSec: pt.songTimeSec
      };
    };

    const pickColor = (pt) => {
      if (withTargets) {
        const ptTime = Number.isFinite(pt.songTimeSec) ? pt.songTimeSec : songTime;
        const activeTarget = findActiveTargetNote(
          state.activeSong.notes,
          ptTime,
          state.octaveShift,
          0.1
        );
        if (activeTarget) {
          return evaluatePitchAgainstTarget(pt.midi, activeTarget.targetMidi).color;
        }
        return '#06B6D4';
      }
      if (state.drillMode === 'hold') {
        return pt.inHoldBand ? '#10B981' : '#F59E0B';
      }
      if (pt.zone === 'high') return '#06B6D4';
      if (pt.zone === 'passaggio') return '#F59E0B';
      return '#10B981';
    };

    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    // Kurze Konsonanten-Lücken (<= 250 ms & <= 4 Halbtöne) dünner & leicht transparent überbrücken
    if (bridges.length > 0) {
      ctx.save();
      ctx.lineWidth = 2.4 * dpr;
      ctx.globalAlpha = 0.5;
      for (const b of bridges) {
        const p1 = toCanvasPt(b.from);
        const p2 = toCanvasPt(b.to);
        ctx.strokeStyle = pickColor(b.to);
        ctx.beginPath();
        ctx.moveTo(p1.x, p1.y);
        ctx.lineTo(p2.x, p2.y);
        ctx.stroke();
      }
      ctx.restore();
    }

    // Stabile Leuchtspur (lineWidth = 4, sanfter Glow, glatte quadratische Bezier-Übergänge)
    for (const seg of segments) {
      if (seg.length === 0) continue;
      const pts = seg.map(toCanvasPt);
      const color = pickColor(pts[pts.length - 1]);

      ctx.save();
      ctx.strokeStyle = color;
      ctx.fillStyle = color;
      ctx.lineWidth = 4 * dpr;
      ctx.shadowColor = color;
      ctx.shadowBlur = 10 * dpr;
      ctx.beginPath();
      if (pts.length === 1) {
        ctx.arc(pts[0].x, pts[0].y, 2.2 * dpr, 0, Math.PI * 2);
        ctx.fill();
      } else {
        ctx.moveTo(pts[0].x, pts[0].y);
        for (let i = 1; i < pts.length - 1; i++) {
          const midX = (pts[i].x + pts[i + 1].x) / 2;
          const midY = (pts[i].y + pts[i + 1].y) / 2;
          ctx.quadraticCurveTo(pts[i].x, pts[i].y, midX, midY);
        }
        const tail = pts[pts.length - 1];
        ctx.lineTo(tail.x, tail.y);
        ctx.stroke();
      }
      ctx.restore();
    }

    // Klarer, stabiler Positions-Punkt exakt an der "Jetzt"-Linie
    if (latestRendered && now - latestRendered.ts < HOLD_MS) {
      const cPt = toCanvasPt(latestRendered);
      const anchorX = withTargets ? nowX : rightMargin;
      const dotColor = pickColor(cPt);

      ctx.save();
      ctx.shadowColor = dotColor;
      ctx.shadowBlur = 12 * dpr;
      ctx.fillStyle = dotColor;
      ctx.beginPath();
      ctx.arc(anchorX, cPt.y, 6 * dpr, 0, Math.PI * 2);
      ctx.fill();

      ctx.shadowBlur = 0;
      ctx.strokeStyle = '#FFFFFF';
      ctx.lineWidth = 1.8 * dpr;
      ctx.stroke();

      if (withTargets && liveTargetEval && liveTargetEval.arrow) {
        ctx.fillStyle = liveTargetEval.color;
        ctx.font = `700 ${Math.round(14 * dpr)}px system-ui, sans-serif`;
        ctx.fillText(liveTargetEval.arrow, anchorX + 10 * dpr, cPt.y);
      }
      ctx.restore();
    }
  }

  // ─── Songs & 1-Tap-Sync Lyrics ────────────────────────────────────────────

  function hasTargetNotes(song = state.activeSong) {
    return Boolean(song && Array.isArray(song.notes) && song.notes.length > 0);
  }

  function isSpotifyDrivingActiveSong() {
    if (!state.spotifyPoller || !isSpotifyConnected()) return false;
    const sp = state.spotifyPoller.getInterpolatedState();
    return Boolean(state.activeSong?.spotifyId && sp.trackId === state.activeSong.spotifyId);
  }

  function getActiveSongClock(now = performance.now()) {
    if (isSpotifyDrivingActiveSong()) {
      const sp = state.spotifyPoller.getInterpolatedState(now);
      return {
        source: 'spotify',
        playing: sp.playing,
        timeSec: sp.timeSec
      };
    }

    const playing = state.lyricsPlaying && !state.lyricsPaused;
    const timeSec = playing
      ? Math.max(0, state.lyricsAnchorSongSec + (now - state.lyricsAnchorWallMs) / 1000)
      : Math.max(0, state.lyricsAnchorSongSec);
    return {
      source: 'manual',
      playing,
      timeSec
    };
  }

  function updateOctaveButtonUI() {
    if (!dom.btnOctaveShift) return;
    const show = hasTargetNotes() && state.drillMode === 'sing';
    dom.btnOctaveShift.hidden = !show;
    if (!show) return;
    const st = Math.round(state.octaveShift / 12);
    const shiftStr = st > 0 ? `+${st}` : String(st);
    dom.btnOctaveShift.textContent = state.octaveAuto ? `Okt: Auto (${shiftStr})` : `Okt: ${shiftStr} Okt`;
  }

  function updateSyncLyricsUI(songSec) {
    const showStrip = hasTargetNotes() && state.drillMode === 'sing';
    if (!dom.syncLyricsStrip) return;
    dom.syncLyricsStrip.hidden = !showStrip;
    if (!showStrip) return;

    const pair = findSyncLyricPair(state.activeLyrics, songSec);
    if (dom.syncLyricCurrent && dom.syncLyricCurrent.textContent !== pair.currentText) {
      dom.syncLyricCurrent.textContent = pair.currentText;
    }
    if (dom.syncLyricNext && dom.syncLyricNext.textContent !== pair.nextText) {
      dom.syncLyricNext.textContent = pair.nextText;
    }
    if (dom.btnToggleLyricsDrawer) {
      dom.btnToggleLyricsDrawer.textContent = state.lyricsDrawerOpen ? 'Aus' : 'Text';
    }
  }

  async function selectSong(songId, opts = {}) {
    if (!songId) {
      state.activeSong = null;
      state.activeLyrics = [];
      state.octaveShift = 0;
      state.octaveAuto = true;
      localStorage.removeItem(LS_LAST_SONG);
    } else {
      const song = await getSong(songId);
      if (!song) {
        state.activeSong = null;
        state.activeLyrics = [];
        state.octaveShift = 0;
        state.octaveAuto = true;
      } else {
        state.activeSong = song;
        state.activeLyrics = parseLrcLyrics(song.syncedLyrics, song.plainLyrics);
        state.octaveAuto = true;
        state.octaveShift = hasTargetNotes(song)
          ? computeAutoOctaveShift(song.notes, state.profile)
          : 0;
        localStorage.setItem(LS_LAST_SONG, String(song.id));
      }
    }

    if (!opts.fromSpotify) {
      state.lyricsPlaying = false;
      state.lyricsPaused = false;
      state.lyricsAnchorSongSec = 0;
    }
    state.lyricsDrawerOpen = false;
    state.activeLyricIndex = -1;
    if (dom.lyricsClock) dom.lyricsClock.textContent = '0:00';

    if (hasTargetNotes(state.activeSong)) {
      const initBounds = computePercentileViewportBounds(
        state.activeSong.notes,
        state.octaveShift,
        state.profile.lowMidi,
        state.profile.highMidi
      );
      state.viewportMinMidi = initBounds.minMidi;
      state.viewportMaxMidi = initBounds.maxMidi;
    }

    updateActiveSongHeader();
    renderLyricsList();
    updateLyricsControlsUI();
    updateOctaveButtonUI();
    updateSyncLyricsUI(0);
    setDrillMode(state.drillMode);
    updateLiveTelemetryUI(null);
    updateSpotifyLivePill(state.spotifyPoller?.getInterpolatedState() || {});
  }

  function updateActiveSongHeader() {
    if (!dom.activeSongPill || !dom.btnClearSong) return;
    if (state.activeSong) {
      dom.activeSongPill.textContent = `${state.activeSong.title} – ${state.activeSong.artist}`;
      dom.btnClearSong.hidden = false;
    } else {
      dom.activeSongPill.textContent = 'Freies Singen (kein Song)';
      dom.btnClearSong.hidden = true;
    }
  }

  function renderLyricsList() {
    if (!dom.lyricsScrollList || !dom.lyricsPanel) return;
    if (!state.activeSong) {
      dom.lyricsPanel.hidden = true;
      dom.lyricsScrollList.innerHTML = '';
      return;
    }

    const withTargets = hasTargetNotes();
    dom.lyricsPanel.hidden = state.drillMode !== 'sing' || (withTargets && !state.lyricsDrawerOpen);
    if (!state.activeLyrics.length) {
      dom.lyricsScrollList.innerHTML = '<p class="empty-hint">Für diesen Song ist kein Text hinterlegt.</p>';
      if (dom.lyricsControlsRow) {
        dom.lyricsControlsRow.hidden = !(state.drillMode === 'sing' && withTargets);
      }
      return;
    }

    const hasTimedLines = state.activeLyrics.some((l) => Number.isFinite(l.timeSec));
    if (dom.lyricsSyncHint) {
      dom.lyricsSyncHint.textContent = withTargets
        ? 'Ziel-Balken-Modus: Zeile antippen für manuellen Zeitsprung.'
        : hasTimedLines
          ? '1-Tap-Sync: Tippe genau dann auf eine Zeile, wenn du dort mitsingst – erst dann läuft der Text mit.'
          : 'Nur-Text-Modus: Tippe auf eine Zeile als Lesezeichen.';
    }
    if (dom.lyricsControlsRow) {
      dom.lyricsControlsRow.hidden = state.drillMode !== 'sing' || (!hasTimedLines && !withTargets);
    }

    dom.lyricsScrollList.innerHTML = state.activeLyrics
      .map((line, idx) => {
        const timeStr = Number.isFinite(line.timeSec) ? formatClock(line.timeSec) : '--:--';
        const activeClass = idx === state.activeLyricIndex ? ' is-active' : '';
        return `
          <button type="button" class="lyric-line-btn${activeClass}" data-index="${idx}">
            <span class="lyric-line-time">${timeStr}</span>
            <span class="lyric-line-text">${escapeHtml(line.text)}</span>
          </button>
        `;
      })
      .join('');
  }

  function onTapLyricLine(idx) {
    const line = state.activeLyrics[idx];
    if (!line) return;

    state.activeLyricIndex = idx;
    highlightLyricButton(idx);

    if (Number.isFinite(line.timeSec)) {
      state.lyricsAnchorSongSec = line.timeSec;
      state.lyricsAnchorWallMs = performance.now();
      state.lyricsPlaying = true;
      state.lyricsPaused = false;
      if (dom.lyricsClock) dom.lyricsClock.textContent = formatClock(line.timeSec);
      updateSyncLyricsUI(line.timeSec);
      updateLyricsControlsUI();
    }
  }

  function highlightLyricButton(idx) {
    if (!dom.lyricsScrollList) return;
    const buttons = dom.lyricsScrollList.querySelectorAll('.lyric-line-btn');
    buttons.forEach((btn) => {
      const isMatch = Number(btn.dataset.index) === idx;
      btn.classList.toggle('is-active', isMatch);
      if (isMatch) {
        btn.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
    });
  }

  function syncActiveLyricToTime(songSec) {
    let found = -1;
    for (let i = 0; i < state.activeLyrics.length; i++) {
      const t = state.activeLyrics[i].timeSec;
      if (Number.isFinite(t) && t <= songSec + 0.15) {
        found = i;
      }
    }
    if (found !== -1 && found !== state.activeLyricIndex) {
      state.activeLyricIndex = found;
      highlightLyricButton(found);
    }
  }

  function updateLyricsControlsUI() {
    if (!dom.btnLyricsPause) return;
    if (isSpotifyDrivingActiveSong()) {
      const sp = state.spotifyPoller.getInterpolatedState();
      dom.btnLyricsPause.textContent = sp.playing ? 'Spotify Live' : 'Spotify Pause';
      dom.btnLyricsPause.disabled = true;
      return;
    }

    const withTargets = hasTargetNotes();
    if (!state.lyricsPlaying) {
      dom.btnLyricsPause.textContent = withTargets ? 'Start' : 'Wartet auf 1-Tap';
      dom.btnLyricsPause.disabled = !withTargets;
    } else {
      dom.btnLyricsPause.disabled = false;
      dom.btnLyricsPause.textContent = state.lyricsPaused
        ? 'Weiter'
        : withTargets
          ? 'Pause'
          : 'Text pausieren';
    }
  }

  function nudgePlaybackTiming(deltaSec) {
    if (isSpotifyDrivingActiveSong()) {
      const deltaMs = Math.round(deltaSec * 1000);
      const saved = saveSpotifyOffsetMs(getSpotifyOffsetMs() + deltaMs);
      if (dom.spotifyOffsetSlider) dom.spotifyOffsetSlider.value = String(saved);
      if (dom.spotifyOffsetValue) {
        dom.spotifyOffsetValue.textContent = `${saved > 0 ? '+' : ''}${saved} ms`;
      }
      const clock = getActiveSongClock();
      if (dom.lyricsClock) dom.lyricsClock.textContent = formatClock(clock.timeSec);
      syncActiveLyricToTime(clock.timeSec);
      updateSyncLyricsUI(clock.timeSec);
      showToast(`Sync-Offset: ${saved > 0 ? '+' : ''}${saved} ms`);
      return;
    }

    if (!state.activeLyrics.some((l) => Number.isFinite(l.timeSec)) && !hasTargetNotes()) return;
    const now = performance.now();
    const currentSongSec = state.lyricsPlaying && !state.lyricsPaused
      ? state.lyricsAnchorSongSec + (now - state.lyricsAnchorWallMs) / 1000
      : state.lyricsAnchorSongSec;

    const nextSec = Math.max(0, currentSongSec + deltaSec);
    state.lyricsAnchorSongSec = nextSec;
    state.lyricsAnchorWallMs = now;
    if (!state.lyricsPlaying) state.lyricsPlaying = true;
    if (dom.lyricsClock) dom.lyricsClock.textContent = formatClock(nextSec);
    syncActiveLyricToTime(nextSec);
    updateSyncLyricsUI(nextSec);
    updateLyricsControlsUI();
  }

  // ─── LRCLIB Suche & Gespeicherte Songs ────────────────────────────────────

  async function runLrclibSearch(query) {
    const clean = String(query || '').trim();
    if (!clean) {
      showToast('Bitte Songtitel oder Artist eingeben.');
      return;
    }

    if (dom.lrclibResultsSection) dom.lrclibResultsSection.hidden = false;
    if (dom.lrclibResultsStatus) dom.lrclibResultsStatus.textContent = `Suche „${clean}“…`;
    if (dom.lrclibResultsList) dom.lrclibResultsList.innerHTML = '';

    try {
      const results = await searchLrclib(clean);
      state.lrclibResults = results;
      if (dom.lrclibResultsStatus) {
        dom.lrclibResultsStatus.textContent = results.length
          ? `${results.length} Treffer bei LRCLIB`
          : 'Keine passenden Songs gefunden.';
      }
      renderLrclibResults();
    } catch (err) {
      console.error(err);
      if (dom.lrclibResultsStatus) {
        dom.lrclibResultsStatus.textContent = err.message || 'LRCLIB derzeit nicht erreichbar.';
      }
    }
  }

  function renderLrclibResults() {
    if (!dom.lrclibResultsList) return;
    if (!state.lrclibResults.length) {
      dom.lrclibResultsList.innerHTML = '';
      return;
    }

    dom.lrclibResultsList.innerHTML = state.lrclibResults
      .map((item, idx) => {
        const badge = item.hasSynced
          ? '<span class="badge-synced">Synchronisiert</span>'
          : '<span class="badge-plain">Nur Text</span>';
        const dur = item.durationSec ? formatClock(item.durationSec) : '–';
        return `
          <button type="button" class="lrclib-card" data-lrclib-index="${idx}">
            <div class="lrclib-card-info">
              <div class="lrclib-card-title">${escapeHtml(item.title)}</div>
              <div class="lrclib-card-meta">${escapeHtml(item.artist)} · ${dur}</div>
            </div>
            ${badge}
          </button>
        `;
      })
      .join('');
  }

  async function saveAndActivateLrclibHit(idx) {
    const hit = state.lrclibResults[idx];
    if (!hit) return;

    try {
      const songId = hit.lrclibId
        ? `lrclib:${hit.lrclibId}`
        : `lrclib:${Date.now()}:${Math.random().toString(36).slice(2, 6)}`;
      const record = await saveSong({
        id: songId,
        title: hit.title,
        artist: hit.artist,
        album: hit.album,
        durationSec: hit.durationSec,
        syncedLyrics: hit.syncedLyrics,
        plainLyrics: hit.plainLyrics,
        hasSynced: hit.hasSynced,
        source: 'lrclib',
        lrclibId: hit.lrclibId
      });

      state.songs = await getAllSongs();
      await selectSong(record.id);
      renderSavedSongs();
      showToast(`„${record.title}“ offline gespeichert.`);
      switchTab('sing');
    } catch (err) {
      console.error('Fehler beim Speichern des LRCLIB-Songs:', err);
      showToast(err.message || 'Song konnte nicht gespeichert werden.');
    }
  }

  async function handlePlaylistFileSelected(event) {
    const input = event?.target;
    const file = input?.files?.[0];
    if (!file) return;

    try {
      const text = await file.text();
      const result = await importPlaylistPackage(text);
      state.songs = await getAllSongs();

      if (state.activeSong) {
        const updatedActive = state.songs.find((s) => s.id === state.activeSong.id);
        if (updatedActive) {
          await selectSong(updatedActive.id);
        }
      }

      renderSavedSongs();
      const msgParts = [];
      if (result.importedCount > 0) msgParts.push(`${result.importedCount} neu`);
      if (result.updatedCount > 0) msgParts.push(`${result.updatedCount} aktualisiert`);
      showToast(`Playlist importiert: ${msgParts.join(', ') || 'fertig'}.`);
    } catch (err) {
      console.error('Playlist-Import fehlgeschlagen:', err);
      showToast(err.message || 'Playlist-Datei konnte nicht eingelesen werden.');
    } finally {
      if (input) input.value = '';
    }
  }

  async function handleBackupExport() {
    try {
      const url = URL.createObjectURL(new Blob([await exportBackup()], { type: 'application/json' }));
      const link = document.createElement('a');
      link.href = url;
      link.download = `stimmcoach-backup-${new Date().toLocaleDateString('sv-SE')}.json`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 60000);
      showToast('Backup wird heruntergeladen.');
    } catch (err) {
      console.error('Backup-Export fehlgeschlagen:', err);
      showToast('Backup konnte nicht erstellt werden.');
    }
  }

  async function handleBackupFileSelected() {
    const input = dom.backupFileInput;
    const file = input.files?.[0];
    if (!file) return;

    try {
      const result = await importBackup(await file.text());
      state.songs = await getAllSongs();
      state.sessions = await getAllSessions();
      const profile = await getVoiceProfile();
      if (profile?.calibrated) state.profile = profile;
      state.freeViewCenter = null;
      await selectSong(state.activeSong?.id);
      renderSavedSongs();
      renderProfileView();
      renderHistory();
      showToast(`Backup geladen: ${result.newSongs} neue Songs, ${result.newSessions} neue Aufnahmen.`);
    } catch (err) {
      console.error('Backup-Import fehlgeschlagen:', err);
      showToast(err.message || 'Backup konnte nicht geladen werden.', 5000);
    } finally {
      input.value = '';
    }
  }

  function renderSavedSongs() {
    if (dom.songsCountText) {
      dom.songsCountText.textContent = `${state.songs.length} offline gespeichert`;
    }
    if (dom.savedSongsLabel) {
      dom.savedSongsLabel.hidden = state.songs.length === 0;
    }
    if (!dom.savedSongsList) return;

    if (!state.songs.length) {
      dom.savedSongsList.innerHTML = `
        <div class="card">
          <p class="empty-hint">Noch keine Songs gespeichert. Importiere unten eine <code>playlist.json</code>, suche über LRCLIB oder tippe oben auf „Frei singen“.</p>
        </div>
      `;
      return;
    }

    dom.savedSongsList.innerHTML = state.songs
      .map((song) => {
        const isCurrent = state.activeSong && state.activeSong.id === song.id;
        const hasNotes = Array.isArray(song.notes) && song.notes.length > 0;
        const notesBadge = hasNotes
          ? '<span class="badge-notes">Ziel-Balken</span>'
          : '';
        const lyricsBadge = song.hasSynced
          ? '<span class="badge-synced">Synchronisiert</span>'
          : '<span class="badge-plain">Nur Text</span>';
        const dur = song.durationSec ? formatClock(song.durationSec) : '–';
        return `
          <article class="song-card${isCurrent ? ' is-selected' : ''}" data-song-id="${escapeHtml(song.id)}" role="listitem">
            <div class="song-card-top" data-action="select-song" data-song-id="${escapeHtml(song.id)}">
              <div>
                <h3 class="song-card-title">${escapeHtml(song.title)}</h3>
                <p class="song-card-artist">${escapeHtml(song.artist || 'Unbekannt')}</p>
              </div>
              <div class="song-badges">
                ${notesBadge}
                ${lyricsBadge}
                <span class="badge-tag">${dur}</span>
              </div>
            </div>
            <div class="song-card-actions">
              <button type="button" class="chip-btn" data-action="select-song" data-song-id="${escapeHtml(song.id)}">
                ${isCurrent ? 'Aktiv' : 'Singen'}
              </button>
              <button type="button" class="chip-btn" data-action="delete-song" data-song-id="${escapeHtml(song.id)}" aria-label="Song löschen">
                Löschen
              </button>
            </div>
          </article>
        `;
      })
      .join('');
  }

  // ─── Stimmkalibrierung (3 Schritte, reine Pitch-Messung) ──────────────────

  const CAL_STEPS = {
    1: {
      badge: 'Schritt 1 von 3 · Tiefer Bereich',
      title: 'Bequemer tiefer Ton',
      instruction: 'Summe oder singe ca. 2,5 Sekunden lang einen entspannten tiefen Ton auf „Mmm“ – ohne zu brummen oder zu drücken.'
    },
    2: {
      badge: 'Schritt 2 von 3 · Übergangszone',
      title: 'Übergangszone (Passaggio)',
      instruction: 'Singe einen bequemen mittleren Ton und gleite langsam hoch. Hör genau dort auf, wo deine Stimme leichter in die Kopfstimme wechseln will, und tippe dann auf „Fertig“ (höchstens 10 Sekunden).'
    },
    3: {
      badge: 'Schritt 3 von 3 · Hoher Bereich',
      title: 'Lockere Kopfstimme',
      instruction: 'Singe ca. 2,5 Sekunden einen leichten, entspannten hohen Ton auf „Uh“ oder „Oh“ – ohne Pressen.'
    }
  };

  async function openCalibrationModal() {
    await finishActiveRecording();
    state.calActive = true;
    state.calStep = 1;
    state.calCollecting = false;
    state.calCollector = null;
    state.calCaptured = { lowMidi: null, passaggioMidi: null, highMidi: null };

    if (dom.calModal) dom.calModal.hidden = false;
    renderUpdateBar();
    updateCalibrationStepUI();
  }

  function closeCalibrationModal(markSkipped = false) {
    state.calActive = false;
    state.calCollecting = false;
    if (dom.calModal) dom.calModal.hidden = true;
    renderUpdateBar();
    stopMicPipeline();
    if (markSkipped && !state.profile.calibrated) {
      localStorage.setItem(LS_ONBOARDING_SKIPPED, '1');
    }
  }

  function updateCalibrationStepUI() {
    const info = CAL_STEPS[state.calStep];
    if (dom.calStepBadge) dom.calStepBadge.textContent = info.badge;
    if (dom.calTitle) dom.calTitle.textContent = info.title;
    if (dom.calInstruction) dom.calInstruction.textContent = info.instruction;
    if (dom.calProgressFill) dom.calProgressFill.style.width = '0%';
    if (dom.calStatusHint) dom.calStatusHint.textContent = 'Tippe unten auf Start und singe los.';
    if (dom.btnCalAction) {
      const isGlide = state.calStep === 2;
      dom.btnCalAction.textContent = !state.calCollecting
        ? 'Messung starten'
        : isGlide
          ? 'Fertig'
          : 'Misst… weiter singen';
      dom.btnCalAction.disabled = state.calCollecting && !isGlide;
    }
    dom.calDots.forEach((dot) => {
      const stepNum = Number(dot.dataset.calDot);
      dot.classList.toggle('active', stepNum === state.calStep);
      dot.classList.toggle('done', stepNum < state.calStep);
    });
  }

  async function startCalibrationStepMeasurement() {
    if (state.micBusy) return;
    state.micBusy = true;
    try {
      await ensureAudioPipeline();
      state.calCollector = new CalibrationCollector(state.calStep);
      state.calCollecting = true;
      updateCalibrationStepUI();
    } catch (err) {
      stopMicPipeline();
      showToast(err.message || 'Mikrofon für Kalibrierung nicht bereit.', 7000);
    } finally {
      state.micBusy = false;
    }
  }

  function handleCalibrationFrame(frame) {
    if (dom.calLiveNote) {
      dom.calLiveNote.textContent = frame.voiced ? midiToNoteName(frame.midi) : '--';
    }
    if (dom.calLiveHz) {
      dom.calLiveHz.textContent = frame.voiced && frame.f0 ? `${Math.round(frame.f0)} Hz` : '-- Hz';
    }

    if (!state.calCollecting) return;

    const isDone = state.calCollector.pushFrame(frame);
    if (dom.calProgressFill) dom.calProgressFill.style.width = `${state.calCollector.getProgressPct()}%`;
    if (frame.voiced && dom.calStatusHint) {
      dom.calStatusHint.textContent = state.calStep === 2
        ? 'Gleite weiter hoch und tippe am Übergang auf „Fertig“.'
        : 'Super, Ton wird erfasst…';
    }

    if (isDone) finishCalibrationStep();
  }

  async function finishCalibrationStep() {
    state.calCollecting = false;
    const resultMidi = state.calCollector.getResultMidi();
    if (resultMidi === null) {
      updateCalibrationStepUI();
      if (dom.calStatusHint) dom.calStatusHint.textContent = 'Kein Ton erkannt – bitte noch einmal messen.';
      return;
    }

    if (state.calStep === 1) {
      state.calCaptured.lowMidi = resultMidi;
      state.calStep = 2;
      updateCalibrationStepUI();
    } else if (state.calStep === 2) {
      state.calCaptured.passaggioMidi = resultMidi;
      state.calStep = 3;
      updateCalibrationStepUI();
    } else if (state.calStep === 3) {
      state.calCaptured.highMidi = resultMidi;

      let low = state.calCaptured.lowMidi ?? 48;
      let pass = state.calCaptured.passaggioMidi ?? 62;
      let high = state.calCaptured.highMidi ?? 72;

      if (low > high) [low, high] = [high, low];
      if (high - low < 6) high = low + 12;
      if (pass <= low + 1 || pass >= high - 1) {
        pass = Math.round(low + (high - low) * 0.58);
      }

      const saved = await saveVoiceProfile({
        calibrated: true,
        calVersion: 2,
        lowMidi: low,
        lowHz: Number(midiToHz(low).toFixed(2)),
        passaggioMidi: pass,
        passaggioHz: Number(midiToHz(pass).toFixed(2)),
        highMidi: high,
        highHz: Number(midiToHz(high).toFixed(2))
      });
      state.profile = saved;
      state.freeViewCenter = null;
      if (state.octaveAuto && hasTargetNotes()) {
        state.octaveShift = computeAutoOctaveShift(state.activeSong.notes, state.profile);
        updateOctaveButtonUI();
      }
      closeCalibrationModal(false);
      renderProfileView();
      setDrillMode(state.drillMode);
      updateLiveTelemetryUI(null);
      showToast(`Stimmprofil gespeichert (${midiToNoteName(low)} – ${midiToNoteName(high)}).`);
    }
  }

  // ─── Take-Auswertung & Gemini KI-Coach Modal ──────────────────────────────

  function openTakeModal(summary, modeLabel) {
    if (!dom.takeModal) return;

    if (dom.takeModeBadge) dom.takeModeBadge.textContent = modeLabel;
    if (dom.takeSongSubtitle) {
      dom.takeSongSubtitle.textContent = state.activeSong
        ? `${state.activeSong.title} – ${state.activeSong.artist} · ${formatClock(summary.durationSec)}`
        : `Freier Gesang · ${formatClock(summary.durationSec)}`;
    }
    if (dom.takeStabilityVal) dom.takeStabilityVal.textContent = formatStability(summary.stabilityPct);
    if (dom.takeRangeVal) dom.takeRangeVal.textContent = summary.rangeText;
    if (dom.takeSagVal) dom.takeSagVal.textContent = String(summary.saggingPhrases);

    if (state.recordedBlob) {
      state.recordedUrl = URL.createObjectURL(state.recordedBlob);
      if (dom.takeAudioPlayer) {
        dom.takeAudioPlayer.src = state.recordedUrl;
        dom.takeAudioPlayer.hidden = false;
      }
      if (dom.takeAudioEmpty) dom.takeAudioEmpty.hidden = true;
    } else {
      if (dom.takeAudioPlayer) {
        dom.takeAudioPlayer.removeAttribute('src');
        dom.takeAudioPlayer.hidden = true;
      }
      if (dom.takeAudioEmpty) dom.takeAudioEmpty.hidden = false;
    }

    if (dom.takeAiError) dom.takeAiError.hidden = true;
    if (dom.takeAiResult) dom.takeAiResult.hidden = true;
    if (dom.btnAskAi) {
      dom.btnAskAi.disabled = !state.recordedBlob;
      dom.btnAskAi.textContent = 'KI-Gesangslehrer fragen';
    }

    dom.takeModal.hidden = false;
  }

  function closeTakeModal() {
    if (dom.takeModal) dom.takeModal.hidden = true;
    if (dom.takeAudioPlayer && !dom.takeAudioPlayer.paused) {
      dom.takeAudioPlayer.pause();
    }
  }

  async function onAskAiCoach() {
    const settings = getGeminiSettings();
    if (!settings.apiKey) {
      if (dom.takeAiErrorText) {
        dom.takeAiErrorText.textContent = 'Bitte hinterlege zuerst deinen eigenen Google AI Studio API-Key unter „Profil & KI“.';
      }
      if (dom.takeAiError) dom.takeAiError.hidden = false;
      return;
    }

    if (!state.recordedBlob) {
      showToast('Keine Audio-Aufnahme für die Analyse vorhanden.');
      return;
    }

    if (dom.takeAiError) dom.takeAiError.hidden = true;
    if (dom.btnAskAi) {
      dom.btnAskAi.disabled = true;
      dom.btnAskAi.textContent = 'KI hört deine Aufnahme an…';
    }

    // Die Antwort gehört zu diesem Take, auch wenn er inzwischen gelöscht oder ein neuer aufgenommen wurde
    const take = state.currentTakeSummary;
    const sessionId = state.currentTakeSessionId;
    try {
      const modelId = resolveModelId(settings);
      const feedback = await requestAiVocalCoaching({
        audioBlob: state.recordedBlob,
        songTitle: state.activeSong?.title || 'Freier Gesang',
        songArtist: state.activeSong?.artist || '',
        voiceProfile: state.profile,
        stats: state.currentTakeSummary,
        apiKey: settings.apiKey,
        modelId
      });

      if (sessionId) {
        await updateTakeSessionAiFeedback(sessionId, feedback);
        await refreshHistory();
      }

      if (state.currentTakeSummary === take) renderAiResultCard(feedback);
    } catch (err) {
      console.error(err);
      if (state.currentTakeSummary !== take) return;
      if (dom.takeAiErrorText) {
        dom.takeAiErrorText.textContent = err.message || 'KI-Analyse fehlgeschlagen.';
      }
      if (dom.takeAiError) dom.takeAiError.hidden = false;
    } finally {
      if (dom.btnAskAi && state.currentTakeSummary === take) {
        dom.btnAskAi.disabled = false;
        dom.btnAskAi.textContent = 'Erneut analysieren';
      }
    }
  }

  function renderAiResultCard(feedback) {
    if (!dom.takeAiResult) return;
    if (dom.aiSummaryText) dom.aiSummaryText.textContent = feedback.summary || '';
    if (dom.aiScoreBadge) dom.aiScoreBadge.textContent = formatAiScore(feedback.score, ' / 100 Pkt');

    if (dom.aiStrengthsList) {
      dom.aiStrengthsList.innerHTML = (feedback.strengths || [])
        .map((s) => `<li>${escapeHtml(s)}</li>`)
        .join('') || '<li>Keine Angaben</li>';
    }
    if (dom.aiImprovementsList) {
      dom.aiImprovementsList.innerHTML = (feedback.improvements || [])
        .map((s) => `<li>${escapeHtml(s)}</li>`)
        .join('') || '<li>Keine Angaben</li>';
    }
    if (dom.aiExerciseText) {
      dom.aiExerciseText.textContent = feedback.nextExercise || 'Keine Angaben';
    }
    dom.takeAiResult.hidden = false;
  }

  // ─── Profil & KI-Einstellungen + Verlauf ──────────────────────────────────

  function renderProfileView() {
    const p = state.profile;
    if (dom.profileCalBadge) {
      dom.profileCalBadge.textContent = p.calibrated ? 'Kalibriert' : 'Bariton-Standard (A2–G4)';
      dom.profileCalBadge.classList.toggle('badge-good', Boolean(p.calibrated));
    }
    if (dom.profileStatusText) {
      dom.profileStatusText.textContent = p.calibrated
        ? 'Dein Stimmumfang und deine persönliche Übergangszone sind aktiv.'
        : 'Noch nicht kalibriert – Bariton-Standardfenster (A2–G4) aktiv.';
    }
    if (dom.profileLowNote) dom.profileLowNote.textContent = midiToNoteName(p.lowMidi);
    if (dom.profilePassaggioNote) dom.profilePassaggioNote.textContent = midiToNoteName(p.passaggioMidi);
    if (dom.profileHighNote) dom.profileHighNote.textContent = midiToNoteName(p.highMidi);
    if (dom.profileRangeLabel) {
      dom.profileRangeLabel.textContent = `${midiToNoteName(p.lowMidi)} – ${midiToNoteName(p.highMidi)}`;
    }

    // Visuellen Balken zwischen C2 (36) und C6 (84) einordnen
    const spanMin = 36;
    const spanMax = 84;
    const leftPct = Math.max(0, Math.min(95, ((p.lowMidi - spanMin) / (spanMax - spanMin)) * 100));
    const rightPct = Math.max(leftPct + 5, Math.min(100, ((p.highMidi - spanMin) / (spanMax - spanMin)) * 100));
    const passPct = Math.max(leftPct, Math.min(rightPct, ((p.passaggioMidi - spanMin) / (spanMax - spanMin)) * 100));
    if (dom.rangeFill) {
      dom.rangeFill.style.left = `${leftPct}%`;
      dom.rangeFill.style.width = `${rightPct - leftPct}%`;
    }
    if (dom.rangePassaggioMark) {
      dom.rangePassaggioMark.style.left = `${passPct}%`;
    }

    const gemini = getGeminiSettings();
    if (dom.geminiKeyInput) dom.geminiKeyInput.value = gemini.apiKey;
    if (dom.geminiModelSelect) dom.geminiModelSelect.value = gemini.model;
    if (dom.geminiCustomModelInput) dom.geminiCustomModelInput.value = gemini.customModel;
    if (dom.geminiCustomModelWrap) {
      dom.geminiCustomModelWrap.hidden = gemini.model !== 'custom';
    }

    renderSpotifyProfileUI();
    initMicDeviceUI();
  }

  function renderSpotifyProfileUI() {
    const connected = isSpotifyConnected();
    if (dom.spotifyStatusBadge) {
      dom.spotifyStatusBadge.textContent = connected ? 'Verbunden' : 'Getrennt';
      dom.spotifyStatusBadge.classList.toggle('good-text', connected);
    }
    if (dom.spotifyClientIdInput) {
      dom.spotifyClientIdInput.value = getSpotifyClientId();
    }
    if (dom.spotifyRedirectUri) {
      dom.spotifyRedirectUri.value = getSpotifyRedirectUri();
    }
    if (dom.btnSpotifyConnect) {
      dom.btnSpotifyConnect.textContent = connected ? 'Neu verbinden' : 'Mit Spotify verbinden';
    }
    if (dom.btnSpotifyDisconnect) {
      dom.btnSpotifyDisconnect.hidden = !connected;
    }
    const offsetMs = getSpotifyOffsetMs();
    if (dom.spotifyOffsetSlider) {
      dom.spotifyOffsetSlider.value = String(offsetMs);
    }
    if (dom.spotifyOffsetValue) {
      dom.spotifyOffsetValue.textContent = `${offsetMs > 0 ? '+' : ''}${offsetMs} ms`;
    }
  }

  async function refreshHistory() {
    state.sessions = await getAllSessions();
    renderHistory();
  }

  function renderHistory() {
    const total = state.sessions.length;
    const shown = state.sessions.slice(0, state.historyLimit);
    const selected = state.selectedSessionIds;

    if (dom.historyCount) {
      dom.historyCount.textContent = total > shown.length ? `${shown.length} von ${total}` : `${total}`;
    }
    if (dom.btnHistorySelect) dom.btnHistorySelect.hidden = Boolean(selected) || total === 0;
    if (dom.btnHistoryMore) {
      dom.btnHistoryMore.hidden = total <= shown.length;
      dom.btnHistoryMore.textContent = `Mehr anzeigen (noch ${total - shown.length})`;
    }
    renderHistorySelection();
    if (!dom.historyList) return;

    if (!total) {
      dom.historyList.innerHTML = '<p class="empty-hint">Noch keine Aufnahmen gespeichert. Starte deinen ersten Take!</p>';
      return;
    }

    dom.historyList.innerHTML = shown
      .map((s) => {
        const dateStr = new Date(s.createdAt).toLocaleDateString('de-DE', {
          day: '2-digit',
          month: '2-digit',
          hour: '2-digit',
          minute: '2-digit'
        });
        const scoreStr = s.aiFeedback
          ? formatAiScore(s.aiScore, ' Pkt')
          : Number.isFinite(s.stabilityPct) ? `${s.stabilityPct} %` : '–';
        return `
          <button type="button" class="history-item" data-session-id="${escapeHtml(s.id)}"${selected ? ` aria-pressed="${selected.has(s.id)}"` : ''}>
            <div>
              <span class="history-item-title">${escapeHtml(s.songTitle || 'Freies Singen')}</span>
              <span class="history-item-meta">${dateStr} · Stabilität ${formatStability(s.stabilityPct)} · ${escapeHtml(s.rangeText || '–')}</span>
            </div>
            <span class="history-item-score">${scoreStr}</span>
          </button>
        `;
      })
      .join('');
  }

  function renderHistorySelection() {
    const selected = state.selectedSessionIds;
    if (dom.historySelectBar) dom.historySelectBar.hidden = !selected;
    if (!selected) return;

    const total = state.sessions.length;
    const notShown = state.sessions.slice(state.historyLimit).filter((s) => selected.has(s.id)).length;
    if (dom.historySelectInfo) {
      dom.historySelectInfo.textContent =
        `${selected.size} von ${total} ausgewählt` + (notShown ? `, davon ${notShown} noch nicht angezeigt` : '');
    }
    if (dom.btnHistoryDelete) {
      dom.btnHistoryDelete.textContent = `Löschen (${selected.size})`;
      dom.btnHistoryDelete.disabled = selected.size === 0;
    }
  }

  function setHistorySelection(selectedIds) {
    state.selectedSessionIds = selectedIds;
    renderHistory();
  }

  function onHistoryItemClick(item) {
    const session = state.sessions.find((s) => String(s.id) === item.dataset.sessionId);
    if (!session) return;
    const selected = state.selectedSessionIds;
    if (!selected) {
      openHistoryDetail(session.id);
      return;
    }
    if (!selected.delete(session.id)) selected.add(session.id);
    item.setAttribute('aria-pressed', String(selected.has(session.id)));
    renderHistorySelection();
  }

  async function deleteSessionsWithUndo(ids) {
    try {
      const deleted = await deleteSessions(ids);
      await refreshHistory();
      showToast(deleted.length === 1 ? 'Aufnahme gelöscht' : `${deleted.length} Aufnahmen gelöscht`, 6000, async () => {
        try {
          await restoreSessions(deleted);
          await refreshHistory();
          showToast(deleted.length === 1 ? 'Aufnahme wiederhergestellt' : `${deleted.length} Aufnahmen wiederhergestellt`);
        } catch (err) {
          console.error('Wiederherstellen fehlgeschlagen:', err);
          showToast('Wiederherstellen fehlgeschlagen.');
        }
      });
    } catch (err) {
      console.error('Löschen fehlgeschlagen:', err);
      showToast('Löschen fehlgeschlagen.');
    }
  }

  function openHistoryDetail(sessionId) {
    const s = state.sessions.find((item) => String(item.id) === String(sessionId));
    if (!s || !dom.historyDetailModal) return;

    const dateStr = new Date(s.createdAt).toLocaleString('de-DE');
    if (dom.histSubtitle) {
      dom.histSubtitle.textContent = `${s.songTitle || 'Freies Singen'} · ${dateStr}`;
    }

    const fb = s.aiFeedback;
    let html = `
      <div class="metrics-grid">
        <div class="metric-box"><span class="metric-label">Stabilität</span><strong class="metric-value">${formatStability(s.stabilityPct)}</strong></div>
        <div class="metric-box"><span class="metric-label">Tonumfang</span><strong class="metric-value">${escapeHtml(s.rangeText || '–')}</strong></div>
        <div class="metric-box"><span class="metric-label">Abgesackt</span><strong class="metric-value">${s.saggingPhrases ?? 0}</strong></div>
      </div>
    `;

    if (fb) {
      html += `
        <div class="ai-result-card">
          <div class="ai-score-row">
            <div>
              <span class="card-label">KI-Score (${escapeHtml(fb.modelId || 'Gemini')})</span>
              <p class="ai-summary-text">${escapeHtml(fb.summary || '')}</p>
            </div>
            <strong class="ai-score-big">${formatAiScore(fb.score)}</strong>
          </div>
          <div class="ai-block">
            <strong class="ai-block-title good-text">1. Was gut saß</strong>
            <ul class="ai-list">${(fb.strengths || []).map((x) => `<li>${escapeHtml(x)}</li>`).join('') || '<li>Keine Angaben</li>'}</ul>
          </div>
          <div class="ai-block">
            <strong class="ai-block-title warn-text">2. Größte Baustellen</strong>
            <ul class="ai-list">${(fb.improvements || []).map((x) => `<li>${escapeHtml(x)}</li>`).join('') || '<li>Keine Angaben</li>'}</ul>
          </div>
          <div class="ai-block exercise-box">
            <strong class="ai-block-title cyan-text">3. Konkrete Übung</strong>
            <p class="ai-exercise-text">${escapeHtml(fb.nextExercise || 'Keine Angaben')}</p>
          </div>
        </div>
      `;
    } else {
      html += '<p class="empty-hint">Für diesen Take wurde keine KI-Bewertung angefordert.</p>';
    }

    html += `<button type="button" class="btn-secondary compact-btn full-width btn-danger-outline" data-action="delete-session" data-session-id="${escapeHtml(s.id)}">Eintrag löschen</button>`;

    if (dom.histBody) dom.histBody.innerHTML = html;
    dom.historyDetailModal.hidden = false;
  }

  // ─── Event-Bindings ───────────────────────────────────────────────────────

  function bindEvents() {
    dom.navBtns.forEach((btn) => {
      btn.addEventListener('click', () => switchTab(btn.dataset.tab));
    });

    dom.segBtns.forEach((btn) => {
      btn.addEventListener('click', () => setDrillMode(btn.dataset.drillMode));
    });

    dom.btnClearSong?.addEventListener('click', () => selectSong(null));

    dom.btnRecordToggle?.addEventListener('click', () => {
      if (state.isRecording) stopRecordingAndEvaluate();
      else startRecording();
    });

    dom.btnResetTake?.addEventListener('click', resetCurrentTake);

    // 1-Tap-Sync Lyrics
    dom.lyricsScrollList?.addEventListener('click', (ev) => {
      const btn = ev.target.closest('.lyric-line-btn');
      if (!btn) return;
      onTapLyricLine(Number(btn.dataset.index));
    });

    dom.btnLyricsPause?.addEventListener('click', () => {
      const hasNotes = Boolean(state.activeSong?.notes?.length);
      if (!state.lyricsPlaying) {
        if (!hasNotes) return;
        state.lyricsAnchorWallMs = performance.now();
        state.lyricsPlaying = true;
        state.lyricsPaused = false;
      } else if (!state.lyricsPaused) {
        const now = performance.now();
        state.lyricsAnchorSongSec += (now - state.lyricsAnchorWallMs) / 1000;
        state.lyricsPaused = true;
      } else {
        state.lyricsAnchorWallMs = performance.now();
        state.lyricsPaused = false;
      }
      updateLyricsControlsUI();
    });

    dom.btnOctaveShift?.addEventListener('click', () => {
      if (state.octaveAuto) {
        state.octaveAuto = false;
        state.octaveShift = state.octaveShift === -12 ? 0 : state.octaveShift === 0 ? 12 : -12;
      } else if (state.octaveShift === -12) {
        state.octaveShift = 0;
      } else if (state.octaveShift === 0) {
        state.octaveShift = 12;
      } else {
        state.octaveAuto = true;
        state.octaveShift = computeAutoOctaveShift(state.activeSong?.notes || [], state.profile);
      }
      updateOctaveButtonUI();
    });

    dom.btnToggleLyricsDrawer?.addEventListener('click', () => {
      state.lyricsDrawerOpen = !state.lyricsDrawerOpen;
      setDrillMode(state.drillMode);
    });

    dom.btnNudgeBack?.addEventListener('click', () => nudgePlaybackTiming(-0.3));
    dom.btnNudgeForward?.addEventListener('click', () => nudgePlaybackTiming(0.3));

    // Songs, playlist.json Import & LRCLIB
    dom.btnImportPlaylist?.addEventListener('click', () => {
      dom.playlistFileInput?.click();
    });

    dom.playlistFileInput?.addEventListener('change', handlePlaylistFileSelected);

    dom.btnExportBackup?.addEventListener('click', handleBackupExport);
    dom.btnImportBackup?.addEventListener('click', () => dom.backupFileInput?.click());
    dom.backupFileInput?.addEventListener('change', handleBackupFileSelected);

    dom.btnFreeSing?.addEventListener('click', async () => {
      await selectSong(null);
      switchTab('sing');
    });

    dom.lrclibSearchForm?.addEventListener('submit', (ev) => {
      ev.preventDefault();
      runLrclibSearch(dom.lrclibSearchInput?.value);
    });

    dom.btnCloseLrclib?.addEventListener('click', () => {
      if (dom.lrclibResultsSection) dom.lrclibResultsSection.hidden = true;
    });

    dom.lrclibResultsList?.addEventListener('click', (ev) => {
      const card = ev.target.closest('[data-lrclib-index]');
      if (!card) return;
      saveAndActivateLrclibHit(Number(card.dataset.lrclibIndex));
    });

    dom.savedSongsList?.addEventListener('click', async (ev) => {
      const delBtn = ev.target.closest('[data-action="delete-song"]');
      if (delBtn) {
        const songId = delBtn.dataset.songId;
        await deleteSong(songId);
        state.songs = await getAllSongs();
        if (state.activeSong && String(state.activeSong.id) === String(songId)) {
          await selectSong(null);
        }
        renderSavedSongs();
        showToast('Song gelöscht.');
        return;
      }

      const selBtn = ev.target.closest('[data-action="select-song"]');
      if (selBtn) {
        await selectSong(selBtn.dataset.songId);
        switchTab('sing');
      }
    });

    // Calibration Modal
    dom.btnStartCalibration?.addEventListener('click', openCalibrationModal);
    dom.btnCalSkip?.addEventListener('click', () => closeCalibrationModal(true));
    dom.btnCalAction?.addEventListener('click', () => {
      if (state.calCollecting) finishCalibrationStep();
      else startCalibrationStepMeasurement();
    });

    // Spotify OAuth PKCE & Bluetooth-Offset Settings
    dom.spotifyClientIdInput?.addEventListener('change', () => {
      saveSpotifyClientId(dom.spotifyClientIdInput.value);
    });

    dom.btnCopyRedirectUri?.addEventListener('click', async () => {
      const uri = getSpotifyRedirectUri();
      try {
        if (navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(uri);
        } else if (dom.spotifyRedirectUri) {
          dom.spotifyRedirectUri.select();
          document.execCommand('copy');
        }
        showToast('Redirect-URI kopiert.');
      } catch {
        showToast('Bitte URI direkt aus dem Feld kopieren.');
      }
    });

    dom.btnSpotifyConnect?.addEventListener('click', async () => {
      try {
        const cid = dom.spotifyClientIdInput?.value || '';
        await startSpotifyLogin(cid);
      } catch (err) {
        showToast(err.message || 'Spotify-Anmeldung konnte nicht gestartet werden.');
      }
    });

    dom.btnSpotifyDisconnect?.addEventListener('click', () => {
      disconnectSpotify();
      state.spotifyRateLimitText = '';
      syncSpotifyPollingState();
      renderSpotifyProfileUI();
      updateLyricsControlsUI();
      showToast('Spotify getrennt.');
    });

    dom.spotifyOffsetSlider?.addEventListener('input', () => {
      const saved = saveSpotifyOffsetMs(dom.spotifyOffsetSlider.value);
      if (dom.spotifyOffsetValue) {
        dom.spotifyOffsetValue.textContent = `${saved > 0 ? '+' : ''}${saved} ms`;
      }
    });

    // Profil & Gemini Settings
    dom.btnToggleKeyVis?.addEventListener('click', () => {
      if (!dom.geminiKeyInput) return;
      dom.geminiKeyInput.type = dom.geminiKeyInput.type === 'password' ? 'text' : 'password';
    });

    dom.geminiModelSelect?.addEventListener('change', () => {
      if (dom.geminiCustomModelWrap) {
        dom.geminiCustomModelWrap.hidden = dom.geminiModelSelect.value !== 'custom';
      }
    });

    dom.btnSaveGemini?.addEventListener('click', () => {
      saveGeminiSettings({
        apiKey: dom.geminiKeyInput?.value || '',
        model: dom.geminiModelSelect?.value || 'gemini-3.8-flash',
        customModel: dom.geminiCustomModelInput?.value || ''
      });
      showToast('KI-Einstellungen lokal unter vc_ gespeichert.');
    });

    // History
    dom.historyList?.addEventListener('click', (ev) => {
      const card = ev.target.closest('[data-session-id]');
      if (card) onHistoryItemClick(card);
    });
    dom.btnHistoryMore?.addEventListener('click', () => {
      state.historyLimit += 20;
      renderHistory();
    });
    dom.btnHistorySelect?.addEventListener('click', () => {
      setHistorySelection(new Set());
      dom.btnHistoryAll?.focus();
    });
    dom.btnHistoryAll?.addEventListener('click', () => {
      setHistorySelection(new Set(state.sessions.map((s) => s.id)));
    });
    dom.btnHistoryCancel?.addEventListener('click', () => {
      setHistorySelection(null);
      dom.btnHistorySelect?.focus();
    });
    dom.btnHistoryDelete?.addEventListener('click', () => {
      const ids = [...(state.selectedSessionIds || [])];
      if (!ids.length) return;
      setHistorySelection(null);
      deleteSessionsWithUndo(ids);
    });
    dom.btnToastUndo?.addEventListener('click', () => {
      const undo = state.toastAction;
      hideToast();
      undo?.();
    });

    dom.btnHistClose?.addEventListener('click', () => {
      if (dom.historyDetailModal) dom.historyDetailModal.hidden = true;
    });

    dom.histBody?.addEventListener('click', async (ev) => {
      const delBtn = ev.target.closest('[data-action="delete-session"]');
      if (!delBtn) return;
      if (dom.historyDetailModal) dom.historyDetailModal.hidden = true;
      // dataset liefert Text, die Datenbank kennt nur Zahlen als id
      await deleteSessionsWithUndo([Number(delBtn.dataset.sessionId)]);
    });

    // Take Modal
    dom.btnTakeClose?.addEventListener('click', closeTakeModal);
    dom.btnTakeDismiss?.addEventListener('click', closeTakeModal);
    dom.btnTakeDelete?.addEventListener('click', () => {
      const id = state.currentTakeSessionId;
      if (!id) return;
      state.currentTakeSessionId = null;
      state.currentTakeSummary = null;
      closeTakeModal();
      deleteSessionsWithUndo([id]);
    });
    dom.btnTakeRetry?.addEventListener('click', () => {
      closeTakeModal();
      startRecording();
    });
    dom.btnAskAi?.addEventListener('click', onAskAiCoach);
    dom.btnAiGotoProfile?.addEventListener('click', () => {
      closeTakeModal();
      switchTab('profile');
      dom.geminiKeyInput?.focus();
    });

    dom.micDeviceSelect?.addEventListener('change', () => {
      const val = dom.micDeviceSelect.value || MIC_AUTO_VALUE;
      try {
        if (val === MIC_AUTO_VALUE) {
          localStorage.removeItem(LS_MIC_DEVICE_ID);
        } else {
          localStorage.setItem(LS_MIC_DEVICE_ID, val);
        }
      } catch {
        // Ignorieren
      }
      if (!state.isRecording) stopMicPipeline();
      showToast('Mikrofon-Auswahl gespeichert.');
    });

    const handleAppBackgrounded = () => {
      if (state.isRecording) {
        stopRecordingAndEvaluate();
      } else {
        stopMicPipeline();
        if (state.calActive) updateCalibrationStepUI();
      }
    };

    window.addEventListener('resize', resizeCanvas);
    window.addEventListener('pagehide', handleAppBackgrounded);
    document.addEventListener('visibilitychange', () => {
      syncSpotifyPollingState();
      if (document.visibilityState === 'hidden') {
        handleAppBackgrounded();
      } else {
        checkForUpdateQuietly();
      }
    });

    dom.btnUpdateReload?.addEventListener('click', () => window.location.reload());
    dom.btnCheckUpdate?.addEventListener('click', onCheckUpdateClick);
  }

  function populateGeminiModelSelect() {
    if (!dom.geminiModelSelect) return;
    dom.geminiModelSelect.innerHTML = MODEL_PRESETS
      .map((preset) => `<option value="${escapeHtml(preset.id)}">${escapeHtml(preset.label)}</option>`)
      .join('');
  }

  function updateSpotifyLivePill(info = {}) {
    if (!dom.spotifySyncPill) return;
    if (!isSpotifyConnected()) {
      dom.spotifySyncPill.hidden = true;
      return;
    }
    dom.spotifySyncPill.hidden = false;
    if (state.spotifyRateLimitText) {
      dom.spotifySyncPill.textContent = state.spotifyRateLimitText;
      dom.spotifySyncPill.classList.add('is-paused');
      return;
    }
    if (info.playing) {
      const matched = state.activeSong?.spotifyId && info.track?.spotifyId === state.activeSong.spotifyId;
      dom.spotifySyncPill.textContent = matched ? 'Spotify · Live' : 'Spotify · Läuft';
      dom.spotifySyncPill.classList.remove('is-paused');
    } else {
      dom.spotifySyncPill.textContent = 'Spotify · Pause';
      dom.spotifySyncPill.classList.add('is-paused');
    }
  }

  function syncSpotifyPollingState() {
    if (!state.spotifyPoller) return;
    const isVisible = typeof document === 'undefined' || document.visibilityState !== 'hidden';
    const shouldPoll = state.activeTab === 'sing' && isSpotifyConnected() && isVisible;
    state.spotifyPoller.setActive(shouldPoll);
    updateSpotifyLivePill(state.spotifyPoller.getInterpolatedState());
  }

  function initSpotifyPoller() {
    state.spotifyPoller = new SpotifySmartPoller({
      onTrackChange: async (track) => {
        state.spotifyRateLimitText = '';
        state.spotifyLastTrackTitle = track.title || '';
        try {
          const match = await getSongBySpotifyId(track.spotifyId);
          if (match) {
            if (!state.activeSong || state.activeSong.id !== match.id) {
              await selectSong(match.id, { fromSpotify: true });
              showToast(`Spotify-Sync: „${match.title}“ geladen.`);
            }
          } else {
            updateSpotifyLivePill({ playing: true, track });
          }
        } catch (err) {
          console.warn('Spotify-Songsuche in DB fehlgeschlagen:', err);
        }
      },
      onPlaybackUpdate: (info) => {
        if (info && info.playing) {
          state.spotifyRateLimitText = '';
        }
        updateSpotifyLivePill(info);
        updateLyricsControlsUI();
      },
      onRateLimit: (retrySec) => {
        state.spotifyRateLimitText = `Spotify · Limit (${retrySec}s)`;
        updateSpotifyLivePill({ playing: false });
        showToast(`Spotify-Limit erreicht – Sync pausiert für ${retrySec} s.`);
      },
      onAuthError: (msg) => {
        state.spotifyRateLimitText = '';
        renderSpotifyProfileUI();
        updateSpotifyLivePill({});
        showToast(msg || 'Spotify-Verbindung abgelaufen.');
      }
    });
  }

  // ─── Service Worker Registrierung (Strict: scope './') & App-Updates ──────

  async function fetchAppVersion() {
    const response = await fetch('./sw.js', { cache: 'no-cache' });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return parseAppVersion(await response.text());
  }

  /** Kommt über denselben Weg wie app.js (Netz oder Offline-Cache) und passt daher zum laufenden Code. */
  async function initAppVersion() {
    try {
      state.appVersion = await fetchAppVersion();
    } catch {
      // Ohne Netz und Cache bleibt die Version unbekannt
    }
    if (dom.appVersion) dom.appVersion.textContent = `Version ${state.appVersion ?? 'unbekannt'}`;
  }

  function renderUpdateBar() {
    if (!dom.updateBar) return;
    const show = state.updateAvailable && !state.isRecording && !state.micBusy && !state.calActive;
    if (dom.updateBar.hidden === !show) return;
    dom.updateBar.hidden = !show;
    resizeCanvas();
  }

  /** Nach einem Kaltstart kann der Code schon neu sein, bevor der neue Service Worker übernimmt – dann kein Hinweis. */
  async function onNewServiceWorker() {
    await versionReady;
    const active = await fetchAppVersion().catch(() => null);
    if (active !== null && active === state.appVersion) return;
    state.updateAvailable = true;
    renderUpdateBar();
  }

  async function checkForUpdateQuietly() {
    if (!state.swRegistration || Math.abs(Date.now() - state.lastUpdateCheckMs) < 60000) return;
    state.lastUpdateCheckMs = Date.now();
    try {
      await state.swRegistration.update();
    } catch {
      // Offline: beim nächsten Öffnen erneut
    }
  }

  async function onCheckUpdateClick() {
    if (dom.updateStatus) dom.updateStatus.textContent = 'Suche…';
    let message;
    try {
      // update() scheitert offline, während fetch dann aus dem Cache antworten würde
      if (state.swRegistration) await state.swRegistration.update();
      if ((await fetchAppVersion()) !== state.appVersion) state.updateAvailable = true;
      message = state.updateAvailable ? 'Neue Version verfügbar' : 'Du hast die neueste Version';
    } catch {
      message = 'Keine Verbindung';
    }
    if (dom.updateStatus) dom.updateStatus.textContent = message;
    renderUpdateBar();
  }

  async function registerServiceWorker() {
    if (!('serviceWorker' in navigator)) return;
    let hadController = Boolean(navigator.serviceWorker.controller);
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (hadController) onNewServiceWorker();
      hadController = true;
    });
    try {
      state.swRegistration = await navigator.serviceWorker.register('./sw.js', { scope: './' });
      await checkForUpdateQuietly();
    } catch (err) {
      console.warn('Service Worker Registrierung fehlgeschlagen:', err);
    }
  }

  // ─── Bootstrap ────────────────────────────────────────────────────────────

  async function bootstrap() {
    await openDB();
    await cleanupLegacyUltraStarSongs();

    let spotifyCallback = { handled: false };
    try {
      spotifyCallback = await handleSpotifyRedirectCallback();
    } catch (err) {
      spotifyCallback = { handled: true, ok: false, error: err.message };
    }

    const loadedProfile = await getVoiceProfile();
    state.profile = loadedProfile && loadedProfile.calibrated ? loadedProfile : { ...DEFAULT_PROFILE };
    state.songs = await getAllSongs();
    state.sessions = await getAllSessions();

    if (dom.wakeLockIndicator) dom.wakeLockIndicator.hidden = true;
    populateGeminiModelSelect();
    initSpotifyPoller();

    const lastSongId = localStorage.getItem(LS_LAST_SONG);
    if (lastSongId) {
      await selectSong(lastSongId);
    } else {
      updateActiveSongHeader();
      renderLyricsList();
    }

    bindEvents();
    resizeCanvas();
    renderProfileView();
    renderSavedSongs();
    renderHistory();
    setDrillMode('sing');
    updateLiveTelemetryUI(null);
    registerServiceWorker();
    syncSpotifyPollingState();

    if (spotifyCallback.handled) {
      if (spotifyCallback.ok) {
        showToast('Mit Spotify verbunden!');
      } else {
        showToast(spotifyCallback.error || 'Spotify-Anmeldung fehlgeschlagen.');
        switchTab('profile');
      }
    } else if (!state.profile.calibrated && !localStorage.getItem(LS_ONBOARDING_SKIPPED)) {
      openCalibrationModal();
    } else if (needsRecalibration(state.profile) && !localStorage.getItem(LS_RECAL_ASKED)) {
      localStorage.setItem(LS_RECAL_ASKED, '1');
      await openCalibrationModal();
      if (dom.calStatusHint) {
        dom.calStatusHint.textContent =
          'Deine Übergangszone wurde bisher ungenau gemessen. Bitte miss einmal neu – dein altes Profil bleibt bis dahin erhalten.';
      }
    }

    state.rafId = requestAnimationFrame(renderLoop);
  }

  const versionReady = initAppVersion();

  bootstrap().catch((err) => {
    console.error('Initialisierung fehlgeschlagen:', err);
    showToast('Fehler beim Laden der App-Datenbank.');
  });
}

if (typeof document !== 'undefined') {
  initApp();
}
