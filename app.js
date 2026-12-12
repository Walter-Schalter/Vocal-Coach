/* StimmCoach Haupt-Controller – UI, Canvas-Piano-Roll, AudioWorklet, Aufnahme & Import */

import {
  deleteSong,
  deleteSongAudio,
  getAllSongs,
  getRecentSessions,
  getSong,
  getSongAudio,
  getVoiceProfile,
  restoreDemoSongs,
  saveSessionResult,
  saveSong,
  saveSongAudio,
  saveVoiceProfile,
  seedDemoSongsIfNeeded,
  updateSongOctave
} from './db.js';
import {
  computeRecommendedOctaveShift,
  getBuiltInDemoSongs,
  hzToMidi,
  midiToHz,
  midiToNoteName,
  parseUltraStar
} from './ultrastar-parser.js';
import { SyncEngine } from './sync-engine.js';
import { CoachEngine } from './coach-rules.js';

const DEFAULT_PROFILE = {
  id: 'default',
  isDefault: true,
  lowMidi: 45, // A2
  passaggioMidi: 58, // A#3
  highMidi: 67, // G4
  lowHz: midiToHz(45),
  passaggioHz: midiToHz(58),
  highHz: midiToHz(67),
  chestSpectralRatio: 4.0,
  passaggioSpectralRatio: -1.0,
  headSpectralRatio: -6.0,
  rangeLabel: 'Standard-Stimmumfang (A2 – G4)'
};

const CALIBRATION_STEPS = [
  {
    step: 1,
    title: 'Bequemer tiefer Ton',
    instruction:
      'Summe oder singe ca. 3 Sekunden lang einen ganz entspannten, tiefen Ton (z. B. ein lockeres „Mmm“).',
    targetMs: 2400,
    maxWaitMs: 8500
  },
  {
    step: 2,
    title: 'Übergangszone (Passaggio)',
    instruction:
      'Gleite von einem bequemen mittleren Ton langsam wie eine Sirene nach oben bis zu dem Punkt, wo deine Stimme leicht werden oder kippen will.',
    targetMs: 3600,
    maxWaitMs: 10500
  },
  {
    step: 3,
    title: 'Leichte Kopfstimme',
    instruction:
      'Singe ca. 3 Sekunden lang einen lockeren, leichten hohen Ton auf „Wu“ – ohne Druck und eher leise.',
    targetMs: 2400,
    maxWaitMs: 8500
  }
];

const state = {
  activeTab: 'training',
  songs: [],
  currentSongRecord: null,
  parsedSong: null,
  voiceProfile: { ...DEFAULT_PROFILE },
  octaveShift: 0,
  octaveRecommended: 0,
  octaveReason: '',

  syncEngine: null,
  coachEngine: new CoachEngine(),

  // Audio & DSP
  audioCtx: null,
  micStream: null,
  micSource: null,
  workletNode: null,
  silentGain: null,
  micMode: 'idle', // 'idle' | 'training' | 'calibrating'
  latestDsp: {
    voiced: false,
    f0: 0,
    midi: 0,
    confidence: 0,
    dbfs: -80,
    register: null,
    hnr: 0,
    spectralRatio: 0,
    strainRisk: 0,
    timestamp: 0
  },

  // Aufnahme (nur lokal im RAM)
  mediaRecorder: null,
  recordedChunks: [],
  takePlaybackUrl: null,

  // Optionales Instrumental
  backingAudio: new Audio(),
  backingUrl: null,
  hasBackingAudio: false,
  instrumentalEnabled: true,

  // Canvas & Animation
  cameraMidiCenter: 60,
  pitchTrail: [],
  noteFeedback: new Map(), // noteIndex -> 'hit' | 'close' | 'miss'
  lastRenderMs: performance.now(),
  lastDspTickMs: performance.now(),
  wakeLock: null,

  // Kalibrierungs-Assistent
  calStepIndex: 0,
  calRecording: false,
  calStartPerfMs: 0,
  calVoicedMs: 0,
  calLastFrameMs: 0,
  calSamples: [],
  calResults: {
    step1: null,
    step2: null,
    step3: null
  },

  // Audio-Zuordnung für Song-Bibliothek
  pendingAudioSongId: null,
  toastTimer: null
};

// DOM-Referenzen
const els = {
  views: {
    training: document.getElementById('view-training'),
    library: document.getElementById('view-library'),
    profile: document.getElementById('view-profile')
  },
  navBtns: [...document.querySelectorAll('.nav-btn')],

  // Training
  coachBanner: document.getElementById('coach-banner'),
  coachTipText: document.getElementById('coach-tip-text'),
  syncStatusPill: document.getElementById('sync-status-pill'),
  wakeLockIndicator: document.getElementById('wakelock-indicator'),
  activeSongTitle: document.getElementById('active-song-title'),
  activeSongArtist: document.getElementById('active-song-artist'),
  btnInstrumentalToggle: document.getElementById('btn-instrumental-toggle'),
  btnOpenLines: document.getElementById('btn-open-lines'),

  canvas: document.getElementById('piano-roll-canvas'),
  liveNoteBadge: document.getElementById('live-note-badge'),
  liveCentsBadge: document.getElementById('live-cents-badge'),
  liveRegisterBadge: document.getElementById('live-register-badge'),
  liveBreathBadge: document.getElementById('live-breath-badge'),
  waitingOverlay: document.getElementById('waiting-overlay'),

  lyricsBox: document.getElementById('lyrics-box'),
  lyricCurrent: document.getElementById('lyric-current'),
  lyricNext: document.getElementById('lyric-next'),

  octaveBtns: [...document.querySelectorAll('.seg-btn[data-octave]')],
  octaveHint: document.getElementById('octave-hint'),
  btnResetSession: document.getElementById('btn-reset-session'),
  btnStartPause: document.getElementById('btn-start-pause'),
  btnFinishSession: document.getElementById('btn-finish-session'),

  // Library
  libraryCountText: document.getElementById('library-count-text'),
  btnRestoreDemos: document.getElementById('btn-restore-demos'),
  songList: document.getElementById('song-list'),
  usdbSearchInput: document.getElementById('usdb-search-input'),
  btnSearchUsdb: document.getElementById('btn-search-usdb'),
  btnSearchUsdbEu: document.getElementById('btn-search-usdbeu'),
  btnPasteClipboard: document.getElementById('btn-paste-clipboard'),
  btnPickFile: document.getElementById('btn-pick-file'),
  fileTxtInput: document.getElementById('file-txt-input'),
  fileAudioInput: document.getElementById('file-audio-input'),

  // Profile
  profileStatusText: document.getElementById('profile-status-text'),
  profileRangeLabel: document.getElementById('profile-range-label'),
  rangeFill: document.getElementById('range-fill'),
  rangePassaggioMark: document.getElementById('range-passaggio-mark'),
  profileLowNote: document.getElementById('profile-low-note'),
  profilePassaggioNote: document.getElementById('profile-passaggio-note'),
  profileHighNote: document.getElementById('profile-high-note'),
  profileSessionsCount: document.getElementById('profile-sessions-count'),
  recentSessionsList: document.getElementById('recent-sessions-list'),
  btnRecalibrate: document.getElementById('btn-recalibrate'),

  // Calibration Modal
  calModal: document.getElementById('calibration-modal'),
  calStepBadge: document.getElementById('cal-step-badge'),
  btnCalSkip: document.getElementById('btn-cal-skip'),
  calTitle: document.getElementById('cal-title'),
  calInstruction: document.getElementById('cal-instruction'),
  calLiveNote: document.getElementById('cal-live-note'),
  calLiveHz: document.getElementById('cal-live-hz'),
  calProgressFill: document.getElementById('cal-progress-fill'),
  calStatusHint: document.getElementById('cal-status-hint'),
  calDots: [...document.querySelectorAll('[data-cal-dot]')],
  btnCalAction: document.getElementById('btn-cal-action'),

  // Summary Modal
  sumModal: document.getElementById('summary-modal'),
  sumHighscoreBadge: document.getElementById('sum-highscore-badge'),
  btnSumClose: document.getElementById('btn-sum-close'),
  sumSongName: document.getElementById('sum-song-name'),
  sumOverallScore: document.getElementById('sum-overall-score'),
  sumIntonationPct: document.getElementById('sum-intonation-pct'),
  sumStabilityPct: document.getElementById('sum-stability-pct'),
  sumBestScore: document.getElementById('sum-best-score'),
  takePlaybackAudio: document.getElementById('take-playback-audio'),
  takePlaybackEmpty: document.getElementById('take-playback-empty'),
  sumTipsList: document.getElementById('sum-tips-list'),
  btnSumLibrary: document.getElementById('btn-sum-library'),
  btnSumRetry: document.getElementById('btn-sum-retry'),

  // Lines Modal
  linesModal: document.getElementById('lines-modal'),
  btnLinesClose: document.getElementById('btn-lines-close'),
  linesJumpList: document.getElementById('lines-jump-list'),

  // Paste Modal
  pasteModal: document.getElementById('paste-modal'),
  btnPasteClose: document.getElementById('btn-paste-close'),
  pasteTextarea: document.getElementById('paste-textarea'),
  btnPasteSave: document.getElementById('btn-paste-save'),

  toast: document.getElementById('toast')
};

function getLs(key) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function setLs(key, value) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Ignorieren, wenn localStorage blockiert ist
  }
}

function showToast(message, durationMs = 2800) {
  els.toast.textContent = message;
  els.toast.hidden = false;
  if (state.toastTimer) clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => {
    els.toast.hidden = true;
  }, durationMs);
}

function formatTimeSec(sec) {
  const s = Math.max(0, Math.floor(sec || 0));
  const min = Math.floor(s / 60);
  const rem = s % 60;
  return `${min}:${String(rem).padStart(2, '0')}`;
}

function median(values) {
  if (!values.length) return 0;
  const copy = [...values].sort((a, b) => a - b);
  const mid = Math.floor(copy.length / 2);
  return copy.length % 2 === 0 ? (copy[mid - 1] + copy[mid]) / 2 : copy[mid];
}

function quantile(values, q) {
  if (!values.length) return 0;
  const copy = [...values].sort((a, b) => a - b);
  const pos = (copy.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return copy[lo];
  return copy[lo] + (copy[hi] - copy[lo]) * (pos - lo);
}

function deriveVoiceRangeLabel(lowMidi, highMidi) {
  const lowName = midiToNoteName(lowMidi);
  const highName = midiToNoteName(highMidi);
  let category = 'Mittlere Stimmlage';
  if (lowMidi <= 47 && highMidi <= 66) {
    category = 'Tiefe Stimmlage (Bass / Bariton)';
  } else if (lowMidi <= 53 && highMidi <= 72) {
    category = 'Warme Mittellage (Bariton / Alt)';
  } else if (lowMidi >= 56 && highMidi >= 74) {
    category = 'Hohe Stimmlage (Tenor / Sopran)';
  } else if (lowMidi >= 51) {
    category = 'Helle Mittellage (Tenor / Mezzo)';
  }
  return `${category} (${lowName} – ${highName})`;
}

// --- WAKE LOCK ---
async function acquireWakeLock() {
  if (!('wakeLock' in navigator)) {
    els.wakeLockIndicator.textContent = 'Standard-Display';
    return;
  }
  try {
    if (!state.wakeLock) {
      state.wakeLock = await navigator.wakeLock.request('screen');
      state.wakeLock.addEventListener('release', () => {
        state.wakeLock = null;
        els.wakeLockIndicator.textContent = 'Bereit';
      });
    }
    els.wakeLockIndicator.textContent = 'Display bleibt wach';
  } catch {
    els.wakeLockIndicator.textContent = 'Display-Sperre aktiv';
  }
}

async function releaseWakeLock() {
  if (state.wakeLock) {
    try {
      await state.wakeLock.release();
    } catch {
      // Ignorieren
    }
    state.wakeLock = null;
  }
  els.wakeLockIndicator.textContent = 'Display aktiv';
}

// --- AUDIO & WORKLET SETUP ---
async function ensureAudioPipeline() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    throw new Error('Dieser Browser unterstützt keine Mikrofon-Aufnahme.');
  }

  if (!state.micStream) {
    state.micStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: false,
        autoGainControl: false
      }
    });
  }

  if (!state.audioCtx) {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    state.audioCtx = new AudioCtx();
  }
  if (state.audioCtx.state === 'suspended') {
    await state.audioCtx.resume();
  }

  if (!state.workletNode) {
    await state.audioCtx.audioWorklet.addModule('./dsp-worklet.js');
    state.micSource = state.audioCtx.createMediaStreamSource(state.micStream);
    state.workletNode = new AudioWorkletNode(state.audioCtx, 'vocal-dsp-processor');
    state.silentGain = state.audioCtx.createGain();
    state.silentGain.gain.value = 0;

    // Stummer Ausgang zwingend nötig, damit Mobile-Browser process() durchgängig ausführen
    state.micSource.connect(state.workletNode);
    state.workletNode.connect(state.silentGain);
    state.silentGain.connect(state.audioCtx.destination);

    state.workletNode.port.onmessage = (event) => {
      handleDspFrame(event.data);
    };

    pushCalibrationToWorklet(state.voiceProfile);
  }
}

function pushCalibrationToWorklet(profile) {
  if (!state.workletNode || !profile) return;
  state.workletNode.port.postMessage({
    type: 'calibration',
    passaggioHz: profile.passaggioHz || midiToHz(profile.passaggioMidi || 58),
    chestSpectralRatio: profile.chestSpectralRatio ?? 4.0,
    passaggioSpectralRatio: profile.passaggioSpectralRatio ?? -1.0,
    headSpectralRatio: profile.headSpectralRatio ?? -6.0,
    noiseFloorDb: -45.0
  });
}

// --- IN-MEMORY DRY RECORDER ---
function getSupportedRecorderMimeType() {
  if (typeof MediaRecorder === 'undefined') return '';
  const candidates = [
    'audio/webm;codecs=opus',
    'audio/mp4',
    'audio/webm',
    'audio/ogg;codecs=opus'
  ];
  for (const type of candidates) {
    if (MediaRecorder.isTypeSupported(type)) return type;
  }
  return '';
}

function startRecording() {
  if (!state.micStream || typeof MediaRecorder === 'undefined') return;
  state.recordedChunks = [];
  try {
    const mimeType = getSupportedRecorderMimeType();
    const options = mimeType ? { mimeType } : undefined;
    const rec = new MediaRecorder(state.micStream, options);
    rec.ondataavailable = (e) => {
      if (e.data && e.data.size > 0) {
        state.recordedChunks.push(e.data);
      }
    };
    rec.start(250);
    state.mediaRecorder = rec;
  } catch {
    state.mediaRecorder = null;
  }
}

function pauseRecording() {
  if (state.mediaRecorder && state.mediaRecorder.state === 'recording') {
    try {
      state.mediaRecorder.pause();
    } catch {
      // Manche Mobilbrowser unterstützen pause() nicht -> ignorieren
    }
  }
}

function resumeRecording() {
  if (state.mediaRecorder && state.mediaRecorder.state === 'paused') {
    try {
      state.mediaRecorder.resume();
    } catch {
      // Ignorieren
    }
  }
}

function stopRecording() {
  return new Promise((resolve) => {
    const rec = state.mediaRecorder;
    if (!rec || rec.state === 'inactive') {
      resolve(null);
      return;
    }
    rec.onstop = () => {
      const chunks = state.recordedChunks;
      state.recordedChunks = [];
      state.mediaRecorder = null;
      if (!chunks.length) {
        resolve(null);
        return;
      }
      const mimeType = rec.mimeType || 'audio/webm';
      resolve(new Blob(chunks, { type: mimeType }));
    };
    try {
      rec.stop();
    } catch {
      state.mediaRecorder = null;
      resolve(null);
    }
  });
}

// --- DSP FRAME HANDLER ---
function handleDspFrame(rawFrame) {
  if (!rawFrame) return;
  const nowPerf = performance.now();
  const dtSec = Math.min(0.1, Math.max(0.005, (nowPerf - state.lastDspTickMs) / 1000));
  state.lastDspTickMs = nowPerf;

  const midi = rawFrame.voiced && rawFrame.f0 > 0 ? hzToMidi(rawFrame.f0) : 0;
  const frame = {
    ...rawFrame,
    midi
  };
  state.latestDsp = frame;

  if (state.micMode === 'calibrating') {
    processCalibrationFrame(frame, nowPerf);
    return;
  }

  if (state.micMode === 'training' && state.syncEngine) {
    const syncState = state.syncEngine.processFrame(
      {
        time: nowPerf / 1000,
        voiced: frame.voiced,
        f0: frame.f0,
        midi: frame.midi,
        dbfs: frame.dbfs,
        confidence: frame.confidence
      },
      dtSec
    );

    const activeNote =
      syncState.activeNoteIndex >= 0 ? state.parsedSong.notes[syncState.activeNoteIndex] : null;

    const coachResult = state.coachEngine.update({
      nowMs: nowPerf,
      status: syncState.status,
      songTime: syncState.songTime,
      dspFrame: frame,
      targetNote: activeNote,
      octaveShift: state.octaveShift,
      voiceProfile: state.voiceProfile
    });

    // Live-Spur und Noten-Bewertung für die Piano-Roll speichern
    if (syncState.status === 'tracking' && frame.voiced && frame.midi > 0) {
      let pointColorState = coachResult.intonationState;
      if (!activeNote || activeNote.type === 'freestyle') {
        pointColorState = frame.register === 'Kopf' ? 'head' : 'neutral';
      }
      state.pitchTrail.push({
        songTime: syncState.songTime,
        midi: frame.midi,
        state: pointColorState
      });
      if (state.pitchTrail.length > 360) {
        state.pitchTrail.shift();
      }

      if (activeNote && activeNote.type !== 'freestyle') {
        const prevQuality = state.noteFeedback.get(activeNote.index);
        const curQuality = coachResult.intonationState;
        if (!prevQuality || (curQuality === 'hit' && prevQuality !== 'hit')) {
          state.noteFeedback.set(activeNote.index, curQuality);
        }
      }
    }

    syncBackingAudioDuringTracking(syncState);
    updateTrainingTelemetryUI(frame, coachResult, syncState);
  }
}

// --- BACKING AUDIO SYNC ---
function syncBackingAudioDuringTracking(syncState) {
  if (!state.hasBackingAudio || !state.instrumentalEnabled) return;
  const audio = state.backingAudio;
  if (!audio || !audio.src) return;

  if (syncState.status === 'tracking') {
    if (audio.paused) {
      audio.currentTime = Math.max(0, syncState.songTime);
      audio.play().catch(() => {});
    } else if (Math.abs(audio.currentTime - syncState.songTime) > 0.32) {
      audio.currentTime = Math.max(0, syncState.songTime);
    }
  } else if (!audio.paused) {
    audio.pause();
  }
}

function handleSyncEvent(event) {
  if (!event) return;
  if (event.type === 'locked') {
    showToast(`Stelle erkannt: Zeile ${event.lineIndex + 1}`);
    if (state.hasBackingAudio && state.instrumentalEnabled) {
      state.backingAudio.currentTime = Math.max(0, event.songTime);
      state.backingAudio.play().catch(() => {});
    }
  } else if (event.type === 'rewind') {
    els.syncStatusPill.textContent = 'Zurückgespult';
    els.syncStatusPill.className = 'status-pill status-rewind';
    state.pitchTrail = [];
    showToast(`Zurückgesprungen zu Zeile ${event.lineIndex + 1}`);
    if (state.hasBackingAudio && state.instrumentalEnabled) {
      state.backingAudio.currentTime = Math.max(0, event.songTime);
    }
  } else if (event.type === 'jump' || event.type === 'manual-jump') {
    state.pitchTrail = [];
    if (state.hasBackingAudio && state.instrumentalEnabled) {
      state.backingAudio.currentTime = Math.max(0, event.songTime);
    }
  } else if (event.type === 'finished') {
    finishTrainingTake();
  }
  updateLyricsDisplay();
}

// --- UI UPDATES ---
function updateTrainingTelemetryUI(frame, coachResult, syncState) {
  // Coach-Banner ruhig aktualisieren
  els.coachBanner.dataset.severity = coachResult.severity || 'neutral';
  if (els.coachTipText.textContent !== coachResult.text) {
    els.coachTipText.textContent = coachResult.text;
  }

  // Sync Status Pill & Waiting Overlay
  if (syncState.status === 'waiting') {
    els.syncStatusPill.textContent = 'Wartet auf Einsatz';
    els.syncStatusPill.className = 'status-pill status-waiting';
    els.waitingOverlay.hidden = false;
  } else if (syncState.status === 'tracking') {
    els.syncStatusPill.textContent = `Aktiv (${Math.round(syncState.tempoScale * 100)} % Tempo)`;
    els.syncStatusPill.className = 'status-pill status-tracking';
    els.waitingOverlay.hidden = true;
  } else if (syncState.status === 'paused') {
    els.syncStatusPill.textContent = 'Pausiert';
    els.syncStatusPill.className = 'status-pill';
    els.waitingOverlay.hidden = true;
  } else {
    els.syncStatusPill.textContent = 'Bereit';
    els.syncStatusPill.className = 'status-pill';
    els.waitingOverlay.hidden = true;
  }

  // Live Note & Cents
  if (frame.voiced && frame.f0 > 0) {
    els.liveNoteBadge.textContent = midiToNoteName(frame.midi);
    const roundedCents = Math.round(coachResult.cents || 0);
    const sign = roundedCents > 0 ? '+' : '';
    els.liveCentsBadge.textContent = `${sign}${roundedCents} ct`;

    const reg = frame.register || 'Brust';
    els.liveRegisterBadge.dataset.register = reg;
    els.liveRegisterBadge.textContent =
      reg === 'Brust' ? 'Bruststimme' : reg === 'Kopf' ? 'Kopfstimme' : 'Mix';

    if (frame.hnr > 0 && frame.hnr < 7.5) {
      els.liveBreathBadge.textContent = 'Klang: hauchig';
    } else if (frame.strainRisk >= 0.6) {
      els.liveBreathBadge.textContent = 'Klang: gepresst';
    } else {
      els.liveBreathBadge.textContent = 'Klang: klar';
    }
  } else {
    els.liveNoteBadge.textContent = '–';
    els.liveCentsBadge.textContent = `${Math.round(frame.dbfs || -80)} dB`;
    els.liveRegisterBadge.dataset.register = 'none';
    els.liveRegisterBadge.textContent = 'Stimme: –';
    els.liveBreathBadge.textContent = 'Klang: ruhig';
  }

  updateLyricsDisplay();
}

function updateLyricsDisplay() {
  if (!state.parsedSong || !state.parsedSong.lines.length) {
    els.lyricCurrent.textContent = 'Kein Song geladen';
    els.lyricNext.textContent = '';
    return;
  }
  const syncState = state.syncEngine
    ? state.syncEngine.getState()
    : { currentLineIndex: 0, songTime: 0 };
  const lines = state.parsedSong.lines;
  const lineIdx = Math.max(0, Math.min(lines.length - 1, syncState.currentLineIndex));
  const curLine = lines[lineIdx];
  const nextLine = lines[lineIdx + 1] || null;

  // Silben-Highlighting sicher über DOM-Nodes aufbauen
  els.lyricCurrent.textContent = '';
  for (const noteIdx of curLine.noteIndices) {
    const note = state.parsedSong.notes[noteIdx];
    const span = document.createElement('span');
    span.textContent = note.rawText;
    if (syncState.songTime >= note.startSec && syncState.songTime <= note.endSec) {
      span.className = 'lyric-syllable-active';
    } else if (syncState.songTime > note.endSec) {
      span.className = 'lyric-syllable-done';
    }
    els.lyricCurrent.appendChild(span);
  }

  if (!els.lyricCurrent.textContent.trim()) {
    els.lyricCurrent.textContent = curLine.text;
  }

  els.lyricNext.textContent = nextLine ? `Danach: ${nextLine.text}` : 'Ende des Songs';
}

function updateTransportButtons() {
  const status = state.syncEngine ? state.syncEngine.getState().status : 'idle';
  if (status === 'waiting' || status === 'tracking') {
    els.btnStartPause.textContent = 'Pause';
    els.btnStartPause.classList.add('is-active-stop');
    els.btnFinishSession.disabled = false;
  } else if (status === 'paused') {
    els.btnStartPause.textContent = 'Weiter';
    els.btnStartPause.classList.remove('is-active-stop');
    els.btnFinishSession.disabled = false;
  } else {
    els.btnStartPause.textContent = 'Start';
    els.btnStartPause.classList.remove('is-active-stop');
    els.btnFinishSession.disabled = state.coachEngine.scoredSamples === 0 && !state.mediaRecorder;
  }
}

function updateOctaveButtonsUI() {
  for (const btn of els.octaveBtns) {
    const val = Number.parseInt(btn.dataset.octave, 10);
    btn.classList.toggle('active', val === state.octaveShift);
  }
  if (state.octaveShift === 0) {
    els.octaveHint.textContent =
      state.octaveRecommended !== 0
        ? `Empfohlen: ${state.octaveRecommended > 0 ? '+1' : '-1'} Okt`
        : 'Original-Tonlage';
  } else {
    els.octaveHint.textContent =
      state.octaveShift === state.octaveRecommended
        ? `Auto-Anpassung (${state.octaveShift > 0 ? '+1' : '-1'} Okt)`
        : `Manuell (${state.octaveShift > 0 ? '+1' : '-1'} Okt)`;
  }
}

// --- SONG LOADING ---
async function selectSongById(songId, { switchToTraining = false } = {}) {
  const record = await getSong(songId);
  if (!record) return;

  let parsed;
  try {
    parsed = parseUltraStar(record.rawText);
  } catch (err) {
    showToast(err.message || 'Song konnte nicht gelesen werden.');
    return;
  }

  // Aktuelle Session sauber beenden, falls ein anderer Song gewählt wird
  if (state.micMode === 'training') {
    await resetTrainingSession();
  }

  state.currentSongRecord = record;
  state.parsedSong = parsed;
  setLs('vc_last_song_id', record.id);

  const rec = computeRecommendedOctaveShift(parsed, state.voiceProfile);
  state.octaveRecommended = rec.shift;
  state.octaveReason = rec.reason;
  state.octaveShift =
    record.octaveOverride !== null && record.octaveOverride !== undefined
      ? record.octaveOverride
      : rec.shift;

  state.syncEngine = new SyncEngine(parsed, {
    octaveShift: state.octaveShift,
    onSyncEvent: handleSyncEvent
  });
  state.coachEngine.reset();
  state.pitchTrail = [];
  state.noteFeedback.clear();

  // Kamera auf ersten Notenbereich zentrieren
  const firstMid = parsed.lines[0]
    ? (parsed.lines[0].minMidi + parsed.lines[0].maxMidi) / 2
    : parsed.medianMidi;
  state.cameraMidiCenter = firstMid + state.octaveShift;

  // Optionales Instrumental aus IndexedDB laden
  if (state.backingUrl) {
    URL.revokeObjectURL(state.backingUrl);
    state.backingUrl = null;
  }
  state.backingAudio.pause();
  state.backingAudio.removeAttribute('src');
  state.hasBackingAudio = false;

  const audioRecord = await getSongAudio(record.id);
  if (audioRecord && audioRecord.blob) {
    state.backingUrl = URL.createObjectURL(audioRecord.blob);
    state.backingAudio.src = state.backingUrl;
    state.hasBackingAudio = true;
  }
  els.btnInstrumentalToggle.hidden = !state.hasBackingAudio;
  els.btnInstrumentalToggle.setAttribute('aria-pressed', state.instrumentalEnabled ? 'true' : 'false');
  els.btnInstrumentalToggle.textContent = state.instrumentalEnabled
    ? 'Instrumental: An'
    : 'Instrumental: Aus';

  els.activeSongTitle.textContent = parsed.meta.title;
  els.activeSongArtist.textContent = parsed.meta.artist;
  els.coachBanner.dataset.severity = 'neutral';
  els.coachTipText.textContent =
    'Tippe unten auf „Start“ und singe einfach los – ich erkenne deine Stelle automatisch.';
  els.syncStatusPill.textContent = 'Bereit';
  els.syncStatusPill.className = 'status-pill';
  els.waitingOverlay.hidden = true;

  updateOctaveButtonsUI();
  updateLyricsDisplay();
  updateTransportButtons();
  renderLibraryList();

  if (switchToTraining) {
    switchTab('training');
  }
}

// --- TRAINING TRANSPORT ---
async function handleStartPauseClick() {
  if (!state.parsedSong || !state.syncEngine) {
    showToast('Bitte wähle zuerst einen Song aus der Bibliothek.');
    return;
  }

  const currentStatus = state.syncEngine.getState().status;

  if (currentStatus === 'idle' || currentStatus === 'finished') {
    try {
      await ensureAudioPipeline();
    } catch (err) {
      showToast(err.message || 'Mikrofonzugriff fehlgeschlagen. Bitte Berechtigung prüfen.');
      return;
    }

    state.coachEngine.reset();
    state.pitchTrail = [];
    state.noteFeedback.clear();
    state.syncEngine.startWaiting(state.syncEngine.anchorLineIndex || 0);
    state.micMode = 'training';
    startRecording();
    await acquireWakeLock();
    updateTransportButtons();

    const tip = state.coachEngine.update({
      nowMs: performance.now(),
      status: 'waiting',
      voiceProfile: state.voiceProfile
    });
    updateTrainingTelemetryUI(state.latestDsp, tip, state.syncEngine.getState());
  } else if (currentStatus === 'waiting' || currentStatus === 'tracking') {
    state.syncEngine.pause();
    pauseRecording();
    if (!state.backingAudio.paused) state.backingAudio.pause();
    await releaseWakeLock();
    updateTransportButtons();
    updateTrainingTelemetryUI(
      state.latestDsp,
      { ...state.coachEngine.activeTip, cents: state.coachEngine.lastCents },
      state.syncEngine.getState()
    );
  } else if (currentStatus === 'paused') {
    if (state.audioCtx && state.audioCtx.state === 'suspended') {
      await state.audioCtx.resume();
    }
    state.syncEngine.resume();
    resumeRecording();
    await acquireWakeLock();
    updateTransportButtons();
    updateTrainingTelemetryUI(
      state.latestDsp,
      { ...state.coachEngine.activeTip, cents: state.coachEngine.lastCents },
      state.syncEngine.getState()
    );
  }
}

async function resetTrainingSession() {
  state.micMode = 'idle';
  if (state.syncEngine) {
    state.syncEngine.reset();
  }
  state.coachEngine.reset();
  state.pitchTrail = [];
  state.noteFeedback.clear();

  await stopRecording();
  if (!state.backingAudio.paused) {
    state.backingAudio.pause();
  }
  state.backingAudio.currentTime = 0;
  await releaseWakeLock();

  els.coachBanner.dataset.severity = 'neutral';
  els.coachTipText.textContent =
    'Tippe unten auf „Start“ und singe einfach los – ich erkenne deine Stelle automatisch.';
  els.syncStatusPill.textContent = 'Bereit';
  els.syncStatusPill.className = 'status-pill';
  els.waitingOverlay.hidden = true;
  els.liveNoteBadge.textContent = '–';
  els.liveCentsBadge.textContent = '0 ct';
  els.liveRegisterBadge.dataset.register = 'none';
  els.liveRegisterBadge.textContent = 'Stimme: –';
  els.liveBreathBadge.textContent = 'Klang: –';

  updateLyricsDisplay();
  updateTransportButtons();
}

async function finishTrainingTake() {
  if (!state.syncEngine) return;
  state.micMode = 'idle';

  const summary = state.coachEngine.getSummary();
  const audioBlob = await stopRecording();

  if (!state.backingAudio.paused) {
    state.backingAudio.pause();
  }
  await releaseWakeLock();

  state.syncEngine.reset();
  updateTransportButtons();
  els.waitingOverlay.hidden = true;
  els.syncStatusPill.textContent = 'Beendet';
  els.syncStatusPill.className = 'status-pill';

  let highscoreResult = {
    isNewHighscore: false,
    bestScore: state.currentSongRecord?.bestScore ?? summary.overallScore
  };

  if (state.currentSongRecord && summary.scoredSamples > 0) {
    highscoreResult = await saveSessionResult({
      songId: state.currentSongRecord.id,
      songTitle: state.currentSongRecord.title,
      songArtist: state.currentSongRecord.artist,
      overallScore: summary.overallScore,
      intonationPct: summary.intonationPct,
      stabilityPct: summary.stabilityPct,
      octaveShift: state.octaveShift
    });
    state.songs = await getAllSongs();
    state.currentSongRecord = await getSong(state.currentSongRecord.id);
    renderLibraryList();
    renderProfileView();
  }

  openSummaryModal(summary, highscoreResult, audioBlob);
}

function openSummaryModal(summary, highscoreResult, audioBlob) {
  els.sumSongName.textContent = state.parsedSong
    ? `${state.parsedSong.meta.title} – ${state.parsedSong.meta.artist}`
    : '';
  els.sumOverallScore.textContent = `${summary.overallScore} %`;
  els.sumIntonationPct.textContent = `${summary.intonationPct} %`;
  els.sumStabilityPct.textContent = `${summary.stabilityPct} %`;
  els.sumBestScore.textContent =
    typeof highscoreResult.bestScore === 'number' ? `${highscoreResult.bestScore} %` : '–';
  els.sumHighscoreBadge.hidden = !highscoreResult.isNewHighscore;

  // Trockene Mikrofon-Aufnahme bereitstellen
  if (state.takePlaybackUrl) {
    URL.revokeObjectURL(state.takePlaybackUrl);
    state.takePlaybackUrl = null;
  }
  if (audioBlob && audioBlob.size > 0) {
    state.takePlaybackUrl = URL.createObjectURL(audioBlob);
    els.takePlaybackAudio.src = state.takePlaybackUrl;
    els.takePlaybackAudio.hidden = false;
    els.takePlaybackEmpty.hidden = true;
  } else {
    els.takePlaybackAudio.removeAttribute('src');
    els.takePlaybackAudio.hidden = true;
    els.takePlaybackEmpty.hidden = false;
  }

  // Top-3-Verbesserungstipps rendern
  els.sumTipsList.textContent = '';
  for (const item of summary.topTips) {
    const card = document.createElement('div');
    card.className = 'tip-card';

    const title = document.createElement('strong');
    title.className = 'tip-card-title';
    title.textContent = item.title;

    const body = document.createElement('p');
    body.className = 'tip-card-body';
    body.textContent = item.tip;

    const ex = document.createElement('p');
    ex.className = 'tip-card-ex';
    ex.textContent = item.exercise;

    card.append(title, body, ex);
    els.sumTipsList.appendChild(card);
  }

  els.sumModal.hidden = false;
}

// --- PIANO-ROLL CANVAS RENDERER ---
function setupCanvasObserver() {
  const resizeCanvas = () => {
    const rect = els.canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
    const w = Math.round(rect.width * dpr);
    const h = Math.round(rect.height * dpr);
    if (els.canvas.width !== w || els.canvas.height !== h) {
      els.canvas.width = w;
      els.canvas.height = h;
    }
  };

  if (typeof ResizeObserver !== 'undefined') {
    new ResizeObserver(resizeCanvas).observe(els.canvas);
  } else {
    window.addEventListener('resize', resizeCanvas);
  }
  resizeCanvas();
}

function getColorForState(stateName) {
  if (stateName === 'hit') return '#10B981';
  if (stateName === 'close') return '#F59E0B';
  if (stateName === 'miss') return '#EF4444';
  if (stateName === 'head') return '#06B6D4';
  return '#A3A3A3';
}

function drawRoundRect(ctx, x, y, w, h, r) {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.lineTo(x + w - radius, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + radius);
  ctx.lineTo(x + w, y + h - radius);
  ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h);
  ctx.lineTo(x + radius, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - radius);
  ctx.lineTo(x, y + radius);
  ctx.quadraticCurveTo(x, y, x + radius, y);
  ctx.closePath();
}

function renderPianoRoll(nowMs) {
  requestAnimationFrame(renderPianoRoll);
  if (state.activeTab !== 'training') return;

  const canvas = els.canvas;
  const ctx = canvas.getContext('2d');
  if (!ctx || !canvas.width || !canvas.height) return;

  const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
  const width = canvas.width / dpr;
  const height = canvas.height / dpr;

  ctx.save();
  ctx.scale(dpr, dpr);

  // OLED schwarzer / tiefdunkler Hintergrund
  ctx.fillStyle = '#070707';
  ctx.fillRect(0, 0, width, height);

  const song = state.parsedSong;
  const syncState = state.syncEngine
    ? state.syncEngine.getState()
    : { status: 'idle', songTime: 0 };
  const songTime = syncState.songTime;

  const playheadRatio = 0.28;
  const secBehind = 1.5;
  const secAhead = 4.0;
  const totalSecSpan = secBehind + secAhead;
  const playheadX = width * playheadRatio;
  const pxPerSec = width / totalSecSpan;

  // Ziel-Kamerazentrum aus sichtbaren Noten berechnen
  let targetCenterMidi = state.cameraMidiCenter;
  if (song && song.notes.length) {
    const visibleMidis = [];
    for (const n of song.notes) {
      if (n.endSec >= songTime - 1.5 && n.startSec <= songTime + 4.2 && n.type !== 'freestyle') {
        visibleMidis.push(n.midi + state.octaveShift);
      }
    }
    if (visibleMidis.length) {
      targetCenterMidi = (Math.min(...visibleMidis) + Math.max(...visibleMidis)) / 2;
    }
  }
  const dtFrame = Math.min(0.08, (nowMs - state.lastRenderMs) / 1000);
  state.lastRenderMs = nowMs;
  state.cameraMidiCenter += (targetCenterMidi - state.cameraMidiCenter) * Math.min(1, dtFrame * 6);

  const semitoneSpan = 18;
  const topMidi = state.cameraMidiCenter + semitoneSpan / 2;
  const bottomMidi = state.cameraMidiCenter - semitoneSpan / 2;
  const midiToY = (m) => ((topMidi - m) / semitoneSpan) * height;
  const pxPerSemitone = height / semitoneSpan;

  // 1. Halbton-Linien & Oktav-Referenz
  ctx.lineWidth = 1;
  const minLineMidi = Math.floor(bottomMidi);
  const maxLineMidi = Math.ceil(topMidi);
  for (let m = minLineMidi; m <= maxLineMidi; m += 1) {
    const y = Math.round(midiToY(m)) + 0.5;
    const pc = ((m % 12) + 12) % 12;
    ctx.strokeStyle = pc === 0 ? '#1F1F1F' : '#121212';
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(width, y);
    ctx.stroke();

    if (pc === 0 || pc === 5) {
      ctx.fillStyle = '#404040';
      ctx.font = '600 10px -apple-system, BlinkMacSystemFont, sans-serif';
      ctx.fillText(midiToNoteName(m), 6, y - 3);
    }
  }

  // 2. Persönliche Übergangs-Linie (Passaggio) in Cyan
  const passMidi = state.voiceProfile?.passaggioMidi;
  if (Number.isFinite(passMidi) && passMidi >= bottomMidi && passMidi <= topMidi) {
    const py = Math.round(midiToY(passMidi)) + 0.5;
    ctx.save();
    ctx.strokeStyle = 'rgba(6, 182, 212, 0.45)';
    ctx.setLineDash([5, 5]);
    ctx.beginPath();
    ctx.moveTo(0, py);
    ctx.lineTo(width, py);
    ctx.stroke();
    ctx.fillStyle = 'rgba(6, 182, 212, 0.75)';
    ctx.font = '600 10px -apple-system, BlinkMacSystemFont, sans-serif';
    ctx.fillText('Übergang', width - 54, py - 4);
    ctx.restore();
  }

  // 3. Ziel-Notenbalken
  if (song && song.notes.length) {
    const barHeight = Math.max(10, Math.min(20, pxPerSemitone * 0.78));
    ctx.font = '600 11px -apple-system, BlinkMacSystemFont, sans-serif';

    for (const note of song.notes) {
      if (note.endSec < songTime - secBehind - 0.5) continue;
      if (note.startSec > songTime + secAhead + 0.5) break;

      const x = playheadX + (note.startSec - songTime) * pxPerSec;
      const w = Math.max(8, note.durationSec * pxPerSec);
      const y = midiToY(note.midi + state.octaveShift) - barHeight / 2;

      const feedback = state.noteFeedback.get(note.index);
      const isPassedOrActive = note.startSec <= songTime;

      if (note.type === 'freestyle') {
        ctx.save();
        ctx.setLineDash([4, 3]);
        ctx.fillStyle = 'rgba(115, 115, 115, 0.16)';
        ctx.strokeStyle = '#525252';
        drawRoundRect(ctx, x, y, w, barHeight, 5);
        ctx.fill();
        ctx.stroke();
        ctx.restore();
      } else {
        let fillColor = '#1C1C1E';
        let strokeColor = note.type === 'golden' ? '#F59E0B' : '#333333';

        if (feedback && isPassedOrActive) {
          if (feedback === 'hit') {
            fillColor = 'rgba(16, 185, 129, 0.35)';
            strokeColor = '#10B981';
          } else if (feedback === 'close') {
            fillColor = 'rgba(245, 158, 11, 0.32)';
            strokeColor = '#F59E0B';
          } else if (feedback === 'miss') {
            fillColor = 'rgba(239, 68, 68, 0.30)';
            strokeColor = '#EF4444';
          }
        } else if (note.type === 'golden') {
          fillColor = 'rgba(245, 158, 11, 0.16)';
        }

        ctx.fillStyle = fillColor;
        ctx.strokeStyle = strokeColor;
        ctx.lineWidth = note.type === 'golden' ? 1.8 : 1.2;
        drawRoundRect(ctx, x, y, w, barHeight, 6);
        ctx.fill();
        ctx.stroke();
      }

      const label = note.rawText.trim();
      if (label && w >= 22) {
        ctx.fillStyle = '#E5E5E5';
        ctx.fillText(label, x + 5, y + barHeight - 4, Math.max(12, w - 8));
      }
    }
  }

  // 4. Playhead-Linie
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.25)';
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(playheadX, 0);
  ctx.lineTo(playheadX, height);
  ctx.stroke();

  // 5. Gesungene Pitch-Spur
  if (state.pitchTrail.length > 1) {
    ctx.lineWidth = 3;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    for (let i = 1; i < state.pitchTrail.length; i += 1) {
      const p0 = state.pitchTrail[i - 1];
      const p1 = state.pitchTrail[i];
      if (p1.songTime - p0.songTime > 0.18 || p1.songTime < p0.songTime) continue;
      if (p1.songTime < songTime - secBehind - 0.3 || p0.songTime > songTime + 0.5) continue;

      const x0 = playheadX + (p0.songTime - songTime) * pxPerSec;
      const y0 = midiToY(p0.midi);
      const x1 = playheadX + (p1.songTime - songTime) * pxPerSec;
      const y1 = midiToY(p1.midi);

      ctx.strokeStyle = getColorForState(p1.state);
      ctx.beginPath();
      ctx.moveTo(x0, y0);
      ctx.lineTo(x1, y1);
      ctx.stroke();
    }
  }

  // 6. Aktueller Live-Pitch-Punkt auf dem Playhead (auch im Passiv-Start sichtbar!)
  const dsp = state.latestDsp;
  if (dsp.voiced && dsp.midi > 0 && (state.micMode === 'training' || syncState.status === 'waiting')) {
    const clampedMidi = Math.max(bottomMidi + 0.5, Math.min(topMidi - 0.5, dsp.midi));
    const dotY = midiToY(clampedMidi);
    const activeColor =
      syncState.status === 'tracking'
        ? getColorForState(state.coachEngine.lastIntonationState)
        : dsp.register === 'Kopf'
          ? '#06B6D4'
          : '#10B981';

    ctx.fillStyle = activeColor;
    ctx.beginPath();
    ctx.arc(playheadX, dotY, 6.5, 0, Math.PI * 2);
    ctx.fill();

    ctx.strokeStyle = '#FFFFFF';
    ctx.lineWidth = 1.5;
    ctx.stroke();
  }

  ctx.restore();
}

// --- 20-SEKUNDEN 3-SCHRITTE STIMMKALIBRIERUNG ---
function openCalibrationModal() {
  state.calStepIndex = 0;
  state.calRecording = false;
  state.calSamples = [];
  state.calResults = { step1: null, step2: null, step3: null };
  renderCalibrationStepUI();
  els.calModal.hidden = false;
}

function renderCalibrationStepUI() {
  const def = CALIBRATION_STEPS[state.calStepIndex];
  els.calStepBadge.textContent = `Schritt ${def.step} von 3`;
  els.calTitle.textContent = def.title;
  els.calInstruction.textContent = def.instruction;
  els.calLiveNote.textContent = 'Bereit';
  els.calLiveHz.textContent = 'Mikrofon wartet…';
  els.calProgressFill.style.width = '0%';
  els.calStatusHint.textContent = 'Tippe unten auf „Messung starten“, sobald du bereit bist.';
  els.btnCalAction.textContent = 'Messung starten';
  els.btnCalAction.disabled = false;

  els.calDots.forEach((dot, idx) => {
    dot.classList.remove('active', 'done');
    if (idx < state.calStepIndex) dot.classList.add('done');
    else if (idx === state.calStepIndex) dot.classList.add('active');
  });
}

async function startCalibrationStepCapture() {
  if (state.calRecording) return;

  try {
    await ensureAudioPipeline();
  } catch (err) {
    showToast(err.message || 'Mikrofonzugriff für Kalibrierung erforderlich.');
    return;
  }

  // Falls Training lief, sauber anhalten
  if (state.micMode === 'training') {
    await resetTrainingSession();
  }

  await acquireWakeLock();
  state.micMode = 'calibrating';
  state.calRecording = true;
  state.calStartPerfMs = performance.now();
  state.calLastFrameMs = state.calStartPerfMs;
  state.calVoicedMs = 0;
  state.calSamples = [];

  els.btnCalAction.textContent = 'Stimme wird gemessen…';
  els.btnCalAction.disabled = true;
  els.calStatusHint.textContent =
    state.calStepIndex === 1
      ? 'Gleite jetzt langsam von der Mitte nach oben…'
      : 'Halte den Ton ganz locker…';
}

function processCalibrationFrame(frame, nowPerf) {
  if (!state.calRecording) return;
  const def = CALIBRATION_STEPS[state.calStepIndex];
  const dt = Math.min(80, Math.max(0, nowPerf - state.calLastFrameMs));
  state.calLastFrameMs = nowPerf;
  const elapsedTotal = nowPerf - state.calStartPerfMs;

  if (frame.voiced && frame.f0 > 0) {
    state.calVoicedMs += dt;
    state.calSamples.push({
      f0: frame.f0,
      midi: frame.midi,
      spectralRatio: frame.spectralRatio,
      dbfs: frame.dbfs
    });
    els.calLiveNote.textContent = midiToNoteName(frame.midi);
    els.calLiveHz.textContent = `${Math.round(frame.f0)} Hz`;
  } else {
    els.calLiveNote.textContent = 'Warte auf Ton…';
    els.calLiveHz.textContent = `${Math.round(frame.dbfs || -80)} dB`;
  }

  const pct = Math.min(100, Math.round((state.calVoicedMs / def.targetMs) * 100));
  els.calProgressFill.style.width = `${pct}%`;

  const enoughSamples = state.calVoicedMs >= def.targetMs && state.calSamples.length >= 20;
  const timedOut = elapsedTotal >= def.maxWaitMs && state.calSamples.length >= 10;

  if (enoughSamples || timedOut) {
    completeCalibrationStep();
  } else if (elapsedTotal >= def.maxWaitMs && state.calSamples.length < 10) {
    // Zu wenig Signal erkannt -> freundlich wiederholen lassen
    state.calRecording = false;
    state.micMode = 'idle';
    els.btnCalAction.textContent = 'Messung wiederholen';
    els.btnCalAction.disabled = false;
    els.calStatusHint.textContent =
      'Zu wenig Signal erkannt – bitte etwas näher ans Mikrofon singen oder summen.';
  }
}

async function completeCalibrationStep() {
  state.calRecording = false;
  const samples = state.calSamples;

  if (state.calStepIndex === 0) {
    const lowHz = median(samples.map((s) => s.f0));
    const chestSpectralRatio = median(samples.map((s) => s.spectralRatio));
    state.calResults.step1 = {
      lowHz,
      lowMidi: Math.round(hzToMidi(lowHz)),
      chestSpectralRatio
    };
    state.calStepIndex = 1;
    renderCalibrationStepUI();
    els.calStatusHint.textContent = `Tiefer Ton erfasst (${midiToNoteName(state.calResults.step1.lowMidi)}). Bereit für Schritt 2.`;
  } else if (state.calStepIndex === 1) {
    // Übergangszone (Passaggio): Obertonabfall während des Aufwärtsgleitens suchen
    const sorted = [...samples].sort((a, b) => a.f0 - b.f0);
    const lowQuarterCount = Math.max(3, Math.floor(sorted.length * 0.25));
    const baseChestRatio = median(sorted.slice(0, lowQuarterCount).map((s) => s.spectralRatio));

    let passaggioSample = null;
    for (let i = lowQuarterCount; i < sorted.length; i += 1) {
      if (baseChestRatio - sorted[i].spectralRatio >= 2.5) {
        passaggioSample = sorted[i];
        break;
      }
    }

    const passaggioHz = passaggioSample
      ? passaggioSample.f0
      : quantile(sorted.map((s) => s.f0), 0.65);
    const passaggioSpectralRatio = passaggioSample
      ? passaggioSample.spectralRatio
      : median(sorted.map((s) => s.spectralRatio));

    state.calResults.step2 = {
      passaggioHz,
      passaggioMidi: Math.round(hzToMidi(passaggioHz)),
      passaggioSpectralRatio
    };
    state.calStepIndex = 2;
    renderCalibrationStepUI();
    els.calStatusHint.textContent = `Übergang erfasst (${midiToNoteName(state.calResults.step2.passaggioMidi)}). Letzter Schritt!`;
  } else {
    const highHz = median(samples.map((s) => s.f0));
    const headSpectralRatio = median(samples.map((s) => s.spectralRatio));
    state.calResults.step3 = {
      highHz,
      highMidi: Math.round(hzToMidi(highHz)),
      headSpectralRatio
    };
    await finalizeCalibration();
  }
}

async function finalizeCalibration() {
  state.micMode = 'idle';
  await releaseWakeLock();

  const s1 = state.calResults.step1 || { lowMidi: 45, chestSpectralRatio: 4.0 };
  const s2 = state.calResults.step2 || { passaggioMidi: 58, passaggioSpectralRatio: -1.0 };
  const s3 = state.calResults.step3 || { highMidi: 67, headSpectralRatio: -6.0 };

  // Sinnvolle Sortierung sicherstellen
  const ordered = [s1.lowMidi, s2.passaggioMidi, s3.highMidi].sort((a, b) => a - b);
  let lowMidi = Math.max(33, ordered[0]);
  let highMidi = Math.min(88, Math.max(lowMidi + 6, ordered[2]));
  let passaggioMidi = Math.max(lowMidi + 2, Math.min(highMidi - 2, ordered[1]));

  const profile = await saveVoiceProfile({
    id: 'default',
    isDefault: false,
    lowMidi,
    passaggioMidi,
    highMidi,
    lowHz: midiToHz(lowMidi),
    passaggioHz: midiToHz(passaggioMidi),
    highHz: midiToHz(highMidi),
    chestSpectralRatio: s1.chestSpectralRatio,
    passaggioSpectralRatio: s2.passaggioSpectralRatio,
    headSpectralRatio: s3.headSpectralRatio,
    rangeLabel: deriveVoiceRangeLabel(lowMidi, highMidi),
    calibratedAt: Date.now()
  });

  state.voiceProfile = profile;
  setLs('vc_onboarding_skipped', '0');
  pushCalibrationToWorklet(profile);

  // Aktuellen Song ggf. sofort optimal anpassen
  if (state.parsedSong && state.currentSongRecord) {
    const rec = computeRecommendedOctaveShift(state.parsedSong, profile);
    state.octaveRecommended = rec.shift;
    state.octaveReason = rec.reason;
    if (state.currentSongRecord.octaveOverride === null || state.currentSongRecord.octaveOverride === undefined) {
      state.octaveShift = rec.shift;
      if (state.syncEngine) state.syncEngine.setOctaveShift(state.octaveShift);
    }
    updateOctaveButtonsUI();
  }

  els.calModal.hidden = true;
  renderProfileView();
  renderLibraryList();
  showToast(`Stimmprofil gespeichert: ${profile.rangeLabel}`);
}

async function skipCalibration() {
  state.calRecording = false;
  if (state.micMode === 'calibrating') state.micMode = 'idle';
  await releaseWakeLock();
  setLs('vc_onboarding_skipped', '1');
  if (!state.voiceProfile || !state.voiceProfile.calibratedAt) {
    state.voiceProfile = await saveVoiceProfile({ ...DEFAULT_PROFILE });
  }
  els.calModal.hidden = true;
  renderProfileView();
}

// --- LIBRARY & USDB IMPORT ---
async function importUltraStarText(rawText) {
  let parsed;
  try {
    parsed = parseUltraStar(rawText);
  } catch (err) {
    showToast(err.message || 'Der Text ist keine gültige UltraStar-Datei.');
    return false;
  }

  const slug = `${parsed.meta.title}-${parsed.meta.artist}`
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 40);

  const id = `song-${slug || 'import'}-${Date.now().toString(36)}`;
  const record = await saveSong({
    id,
    title: parsed.meta.title,
    artist: parsed.meta.artist,
    genre: parsed.meta.genre || '',
    language: parsed.meta.language || '',
    bpm: parsed.meta.bpm,
    gapMs: parsed.meta.gapMs,
    durationSec: parsed.durationSec,
    minMidi: parsed.minMidi,
    maxMidi: parsed.maxMidi,
    medianMidi: parsed.medianMidi,
    lineCount: parsed.lines.length,
    noteCount: parsed.notes.length,
    rawText,
    isDemo: false,
    octaveOverride: null,
    bestScore: null,
    playCount: 0,
    hasAudio: false,
    audioName: '',
    createdAt: Date.now()
  });

  state.songs = await getAllSongs();
  await selectSongById(record.id, { switchToTraining: true });
  showToast(`Gespeichert: ${parsed.meta.title}`);
  return true;
}

function renderLibraryList() {
  const query = (els.usdbSearchInput.value || '').trim().toLowerCase();
  const filtered = state.songs.filter((s) => {
    if (!query) return true;
    return (
      (s.title || '').toLowerCase().includes(query) ||
      (s.artist || '').toLowerCase().includes(query) ||
      (s.genre || '').toLowerCase().includes(query)
    );
  });

  els.libraryCountText.textContent = `${state.songs.length} Songs dauerhaft offline gespeichert`;
  els.songList.textContent = '';

  if (!filtered.length) {
    const empty = document.createElement('p');
    empty.className = 'empty-hint';
    empty.textContent = query
      ? 'Kein gespeicherter Song passt zu deiner Suche. Klicke unten auf „Auf USDB suchen“.'
      : 'Noch keine Songs vorhanden. Importiere eine .txt-Datei oder lade die Demo-Songs.';
    els.songList.appendChild(empty);
    return;
  }

  for (const song of filtered) {
    const card = document.createElement('article');
    card.className = 'song-card';
    card.setAttribute('role', 'listitem');
    if (state.currentSongRecord && state.currentSongRecord.id === song.id) {
      card.classList.add('is-selected');
    }

    const top = document.createElement('div');
    top.className = 'song-card-top';
    top.addEventListener('click', () => {
      selectSongById(song.id, { switchToTraining: true });
    });

    const info = document.createElement('div');
    const title = document.createElement('h3');
    title.className = 'song-card-title';
    title.textContent = song.title;

    const artist = document.createElement('p');
    artist.className = 'song-card-artist';
    artist.textContent = song.genre ? `${song.artist} · ${song.genre}` : song.artist;

    info.append(title, artist);
    top.appendChild(info);

    const badges = document.createElement('div');
    badges.className = 'song-badges';

    const rangeBadge = document.createElement('span');
    rangeBadge.className = 'badge-tag';
    rangeBadge.textContent = `${midiToNoteName(song.minMidi)} – ${midiToNoteName(song.maxMidi)}`;
    badges.appendChild(rangeBadge);

    const durBadge = document.createElement('span');
    durBadge.className = 'badge-tag';
    durBadge.textContent = formatTimeSec(song.durationSec);
    badges.appendChild(durBadge);

    if (typeof song.bestScore === 'number') {
      const scoreBadge = document.createElement('span');
      scoreBadge.className = 'badge-tag badge-score';
      scoreBadge.textContent = `Bestwert: ${song.bestScore} %`;
      badges.appendChild(scoreBadge);
    }

    if (song.hasAudio) {
      const audioBadge = document.createElement('span');
      audioBadge.className = 'badge-tag badge-audio';
      audioBadge.textContent = 'Instrumental';
      badges.appendChild(audioBadge);
    }

    const actions = document.createElement('div');
    actions.className = 'song-card-actions';

    const leftActions = document.createElement('div');
    leftActions.className = 'song-card-actions-left';

    const btnSing = document.createElement('button');
    btnSing.type = 'button';
    btnSing.className = 'chip-btn';
    btnSing.textContent =
      state.currentSongRecord && state.currentSongRecord.id === song.id ? 'Aktiv' : 'Singen';
    btnSing.addEventListener('click', () => {
      selectSongById(song.id, { switchToTraining: true });
    });

    const btnAudio = document.createElement('button');
    btnAudio.type = 'button';
    btnAudio.className = 'chip-btn';
    btnAudio.textContent = song.hasAudio ? 'Audio ändern' : '+ Instrumental';
    btnAudio.addEventListener('click', () => {
      state.pendingAudioSongId = song.id;
      els.fileAudioInput.value = '';
      els.fileAudioInput.click();
    });

    leftActions.append(btnSing, btnAudio);

    if (song.hasAudio) {
      const btnClearAudio = document.createElement('button');
      btnClearAudio.type = 'button';
      btnClearAudio.className = 'chip-btn';
      btnClearAudio.textContent = 'Audio ×';
      btnClearAudio.addEventListener('click', async () => {
        await deleteSongAudio(song.id);
        state.songs = await getAllSongs();
        if (state.currentSongRecord && state.currentSongRecord.id === song.id) {
          await selectSongById(song.id);
        } else {
          renderLibraryList();
        }
        showToast('Instrumental entfernt.');
      });
      leftActions.appendChild(btnClearAudio);
    }

    const rightActions = document.createElement('div');
    rightActions.className = 'song-card-actions-right';

    const btnDel = document.createElement('button');
    btnDel.type = 'button';
    btnDel.className = 'chip-btn';
    btnDel.textContent = 'Löschen';
    btnDel.addEventListener('click', async () => {
      await deleteSong(song.id);
      state.songs = await getAllSongs();
      if (state.currentSongRecord && state.currentSongRecord.id === song.id) {
        if (state.songs.length) {
          await selectSongById(state.songs[0].id);
        } else {
          state.currentSongRecord = null;
          state.parsedSong = null;
          state.syncEngine = null;
          els.activeSongTitle.textContent = 'Kein Song gewählt';
          els.activeSongArtist.textContent = '';
          updateLyricsDisplay();
        }
      }
      renderLibraryList();
      renderProfileView();
      showToast('Song gelöscht.');
    });
    rightActions.appendChild(btnDel);

    actions.append(leftActions, rightActions);
    card.append(top, badges, actions);
    els.songList.appendChild(card);
  }
}

// --- PROFILE VIEW ---
async function renderProfileView() {
  const p = state.voiceProfile || DEFAULT_PROFILE;
  els.profileStatusText.textContent = p.isDefault
    ? 'Standardwerte aktiv – für beste Ergebnisse kalibrieren'
    : 'Persönlich kalibriert';
  els.profileRangeLabel.textContent =
    p.rangeLabel || deriveVoiceRangeLabel(p.lowMidi, p.highMidi);
  els.profileLowNote.textContent = midiToNoteName(p.lowMidi);
  els.profilePassaggioNote.textContent = midiToNoteName(p.passaggioMidi);
  els.profileHighNote.textContent = midiToNoteName(p.highMidi);

  // Positionierung der visuellen Umfangs-Leiste (MIDI 36..84)
  const minGrid = 36;
  const maxGrid = 84;
  const span = maxGrid - minGrid;
  const leftPct = Math.max(0, Math.min(90, ((p.lowMidi - minGrid) / span) * 100));
  const rightPct = Math.max(leftPct + 8, Math.min(100, ((p.highMidi - minGrid) / span) * 100));
  const passPct = Math.max(
    leftPct + 2,
    Math.min(rightPct - 2, ((p.passaggioMidi - minGrid) / span) * 100)
  );
  els.rangeFill.style.left = `${leftPct}%`;
  els.rangeFill.style.width = `${rightPct - leftPct}%`;
  els.rangePassaggioMark.style.left = `${passPct}%`;

  const sessions = await getRecentSessions(15);
  els.profileSessionsCount.textContent = String(sessions.length);
  els.recentSessionsList.textContent = '';

  if (!sessions.length) {
    const empty = document.createElement('p');
    empty.className = 'empty-hint';
    empty.textContent = 'Noch keine abgeschlossenen Sessions. Starte deinen ersten Song!';
    els.recentSessionsList.appendChild(empty);
    return;
  }

  for (const s of sessions) {
    const row = document.createElement('div');
    row.className = 'session-item';

    const left = document.createElement('div');
    const title = document.createElement('strong');
    title.className = 'session-item-title';
    title.textContent = s.songTitle || 'Song';

    const meta = document.createElement('span');
    meta.className = 'session-item-date';
    const d = new Date(s.createdAt || Date.now());
    const dateStr = d.toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit' });
    meta.textContent = `${dateStr} · Treffer ${s.intonationPct} % · Stabilität ${s.stabilityPct} %`;

    left.append(title, meta);

    const score = document.createElement('strong');
    score.className = 'session-item-score';
    score.textContent = `${s.overallScore} %`;

    row.append(left, score);
    els.recentSessionsList.appendChild(row);
  }
}

// --- LINES MODAL (TAP TO JUMP) ---
function openLinesModal() {
  if (!state.parsedSong || !state.parsedSong.lines.length) {
    showToast('Kein Song mit Textzeilen geladen.');
    return;
  }
  const activeLineIdx = state.syncEngine ? state.syncEngine.getCurrentLineIndex() : 0;
  els.linesJumpList.textContent = '';

  state.parsedSong.lines.forEach((line, idx) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'line-jump-btn';
    if (idx === activeLineIdx) btn.classList.add('is-current');

    const textSpan = document.createElement('span');
    textSpan.className = 'line-jump-text';
    textSpan.textContent = `${idx + 1}. ${line.text}`;

    const timeSpan = document.createElement('span');
    timeSpan.className = 'line-jump-time';
    timeSpan.textContent = formatTimeSec(line.startSec);

    btn.append(textSpan, timeSpan);
    btn.addEventListener('click', () => {
      if (state.syncEngine) {
        state.syncEngine.jumpToLine(idx);
        updateLyricsDisplay();
      }
      els.linesModal.hidden = true;
    });
    els.linesJumpList.appendChild(btn);
  });

  els.linesModal.hidden = false;
}

// --- TAB NAVIGATION ---
function switchTab(tabName) {
  state.activeTab = tabName;
  for (const [key, viewEl] of Object.entries(els.views)) {
    viewEl.hidden = key !== tabName;
  }
  for (const btn of els.navBtns) {
    const active = btn.dataset.tab === tabName;
    btn.classList.toggle('active', active);
    if (active) btn.setAttribute('aria-current', 'page');
    else btn.removeAttribute('aria-current');
  }
  if (tabName === 'profile') {
    renderProfileView();
  }
}

// --- EVENT WIRING ---
function bindEvents() {
  els.navBtns.forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  els.btnStartPause.addEventListener('click', handleStartPauseClick);
  els.btnResetSession.addEventListener('click', resetTrainingSession);
  els.btnFinishSession.addEventListener('click', finishTrainingTake);

  els.btnInstrumentalToggle.addEventListener('click', () => {
    state.instrumentalEnabled = !state.instrumentalEnabled;
    els.btnInstrumentalToggle.setAttribute(
      'aria-pressed',
      state.instrumentalEnabled ? 'true' : 'false'
    );
    els.btnInstrumentalToggle.textContent = state.instrumentalEnabled
      ? 'Instrumental: An'
      : 'Instrumental: Aus';
    if (!state.instrumentalEnabled && !state.backingAudio.paused) {
      state.backingAudio.pause();
    } else if (state.instrumentalEnabled && state.syncEngine) {
      syncBackingAudioDuringTracking(state.syncEngine.getState());
    }
  });

  els.btnOpenLines.addEventListener('click', openLinesModal);
  els.lyricsBox.addEventListener('click', openLinesModal);
  els.btnLinesClose.addEventListener('click', () => {
    els.linesModal.hidden = true;
  });

  els.octaveBtns.forEach((btn) => {
    btn.addEventListener('click', async () => {
      const shift = Number.parseInt(btn.dataset.octave, 10);
      state.octaveShift = shift;
      if (state.syncEngine) state.syncEngine.setOctaveShift(shift);
      if (state.currentSongRecord) {
        await updateSongOctave(state.currentSongRecord.id, shift);
        state.currentSongRecord.octaveOverride = shift;
      }
      updateOctaveButtonsUI();
    });
  });

  // Library & USDB
  els.usdbSearchInput.addEventListener('input', renderLibraryList);

  els.btnSearchUsdb.addEventListener('click', () => {
    const q = (els.usdbSearchInput.value || '').trim();
    const url = q
      ? `https://usdb.animux.de/index.php?link=list&title=${encodeURIComponent(q)}`
      : 'https://usdb.animux.de/';
    window.open(url, '_blank', 'noopener,noreferrer');
  });

  els.btnSearchUsdbEu.addEventListener('click', () => {
    const q = (els.usdbSearchInput.value || '').trim();
    const url = q ? `https://usdb.eu/?s=${encodeURIComponent(q)}` : 'https://usdb.eu/';
    window.open(url, '_blank', 'noopener,noreferrer');
  });

  els.btnPasteClipboard.addEventListener('click', async () => {
    if (navigator.clipboard && navigator.clipboard.readText) {
      try {
        const text = await Promise.race([
          navigator.clipboard.readText(),
          new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 600))
        ]);
        if (text && text.trim()) {
          const ok = await importUltraStarText(text);
          if (ok) return;
        }
      } catch {
        // Fallback öffnen
      }
    }
    els.pasteTextarea.value = '';
    els.pasteModal.hidden = false;
  });

  els.btnPasteClose.addEventListener('click', () => {
    els.pasteModal.hidden = true;
  });

  els.btnPasteSave.addEventListener('click', async () => {
    const text = els.pasteTextarea.value || '';
    const ok = await importUltraStarText(text);
    if (ok) {
      els.pasteModal.hidden = true;
    }
  });

  els.btnPickFile.addEventListener('click', () => {
    els.fileTxtInput.value = '';
    els.fileTxtInput.click();
  });

  els.fileTxtInput.addEventListener('change', async (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    const buffer = await file.arrayBuffer();
    let text = new TextDecoder('utf-8').decode(buffer);
    // Ältere deutsche USDB-Dateien nutzen oft Windows-1252 / ISO-8859-1 für Umlaute
    if (text.includes('\uFFFD')) {
      text = new TextDecoder('iso-8859-1').decode(buffer);
    }
    await importUltraStarText(text);
  });

  els.fileAudioInput.addEventListener('change', async (e) => {
    const file = e.target.files && e.target.files[0];
    const songId = state.pendingAudioSongId;
    state.pendingAudioSongId = null;
    if (!file || !songId) return;

    await saveSongAudio(songId, file, file.name);
    state.songs = await getAllSongs();
    if (state.currentSongRecord && state.currentSongRecord.id === songId) {
      await selectSongById(songId);
    } else {
      renderLibraryList();
    }
    showToast(`Instrumental gespeichert: ${file.name}`);
  });

  els.btnRestoreDemos.addEventListener('click', async () => {
    state.songs = await restoreDemoSongs(getBuiltInDemoSongs(), parseUltraStar);
    renderLibraryList();
    if (!state.currentSongRecord && state.songs.length) {
      await selectSongById(state.songs[0].id);
    }
    showToast('Beispiel-Songs wiederhergestellt.');
  });

  // Calibration
  els.btnRecalibrate.addEventListener('click', openCalibrationModal);
  els.btnCalAction.addEventListener('click', startCalibrationStepCapture);
  els.btnCalSkip.addEventListener('click', skipCalibration);

  // Summary Modal
  els.btnSumClose.addEventListener('click', () => {
    els.sumModal.hidden = true;
  });
  els.btnSumLibrary.addEventListener('click', () => {
    els.sumModal.hidden = true;
    switchTab('library');
  });
  els.btnSumRetry.addEventListener('click', async () => {
    els.sumModal.hidden = true;
    await resetTrainingSession();
    handleStartPauseClick();
  });

  // Wake Lock automatisch erneuern, falls die App in den Vordergrund zurückkehrt
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && state.micMode !== 'idle') {
      acquireWakeLock();
    }
  });
}

// --- BOOTSTRAP ---
async function initApp() {
  bindEvents();
  setupCanvasObserver();
  requestAnimationFrame(renderPianoRoll);

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js', { scope: './' }).catch(() => {});
  }

  const storedProfile = await getVoiceProfile();
  if (storedProfile) {
    state.voiceProfile = storedProfile;
  }

  state.songs = await seedDemoSongsIfNeeded(getBuiltInDemoSongs(), parseUltraStar);
  renderLibraryList();
  await renderProfileView();

  const lastSongId = getLs('vc_last_song_id');
  const initialSong =
    state.songs.find((s) => s.id === lastSongId) || state.songs[0] || null;
  if (initialSong) {
    await selectSongById(initialSong.id);
  }

  // Beim allerersten Start ohne gespeichertes Stimmprofil 20-Sekunden-Kalibrierung öffnen
  const skipped = getLs('vc_onboarding_skipped') === '1';
  if (!storedProfile && !skipped) {
    openCalibrationModal();
  }
}

initApp();
