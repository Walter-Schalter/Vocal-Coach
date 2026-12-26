/* IndexedDB-Wrapper für StimmCoach – strikt isolierte Datenbank 'vocal-coach-db' */

const DB_NAME = 'vocal-coach-db';
const DB_VERSION = 2;

let dbPromise = null;

export function openDB() {
  if (dbPromise) return dbPromise;

  dbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);

    request.onupgradeneeded = (event) => {
      const db = event.target.result;
      const upgradeTx = event.target.transaction;

      let songStore;
      if (!db.objectStoreNames.contains('songs')) {
        songStore = db.createObjectStore('songs', { keyPath: 'id' });
      } else {
        songStore = upgradeTx.objectStore('songs');
      }

      if (!songStore.indexNames.contains('bySpotifyId')) {
        songStore.createIndex('bySpotifyId', 'spotifyId', { unique: false });
      }

      if (!db.objectStoreNames.contains('audioBlobs')) {
        db.createObjectStore('audioBlobs', { keyPath: 'songId' });
      }
      if (!db.objectStoreNames.contains('profile')) {
        db.createObjectStore('profile', { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains('sessions')) {
        const sessionStore = db.createObjectStore('sessions', {
          keyPath: 'id',
          autoIncrement: true
        });
        sessionStore.createIndex('bySongId', 'songId', { unique: false });
      }
    };

    request.onsuccess = () => resolve(request.result);
    request.onerror = () => {
      dbPromise = null;
      reject(request.error || new Error('IndexedDB konnte nicht geöffnet werden.'));
    };
  });

  return dbPromise;
}

function reqToPromise(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function txComplete(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('Datenbank-Transaktion abgebrochen.'));
  });
}

// ─── Reine Helpers für playlist.json-Pakete (auch in Node.js testbar) ─────────

export function normalizeNotesArray(rawNotes) {
  if (!Array.isArray(rawNotes)) return [];
  const valid = [];

  for (const item of rawNotes) {
    if (!Array.isArray(item) || item.length < 3) continue;
    const startSec = Number(item[0]);
    const endSec = Number(item[1]);
    const midi = Number(item[2]);
    if (
      !Number.isFinite(startSec) ||
      !Number.isFinite(endSec) ||
      !Number.isFinite(midi) ||
      startSec < 0 ||
      endSec <= startSec ||
      midi < 24 ||
      midi > 108
    ) {
      continue;
    }
    valid.push([
      Number(startSec.toFixed(3)),
      Number(endSec.toFixed(3)),
      Math.round(midi)
    ]);
  }

  valid.sort((a, b) => a[0] - b[0]);
  return valid;
}

export function formatSecondsToLrcTag(sec) {
  const safe = Math.max(0, Number(sec) || 0);
  const mins = Math.floor(safe / 60);
  const secs = safe - mins * 60;
  const wholeSecs = Math.floor(secs);
  const hundredths = Math.round((secs - wholeSecs) * 100);
  const adjSecs = hundredths === 100 ? wholeSecs + 1 : wholeSecs;
  const adjHundredths = hundredths === 100 ? 0 : hundredths;
  return `[${String(mins).padStart(2, '0')}:${String(adjSecs).padStart(2, '0')}.${String(adjHundredths).padStart(2, '0')}]`;
}

function normalizePlaylistLyrics(entry) {
  let syncedLyrics = '';
  let plainLyrics = '';

  const rawSynced = typeof entry.syncedLyrics === 'string'
    ? entry.syncedLyrics
    : typeof entry.lrc === 'string'
      ? entry.lrc
      : '';
  const rawPlain = typeof entry.plainLyrics === 'string' ? entry.plainLyrics : '';

  if (rawSynced.trim()) {
    syncedLyrics = rawSynced.trim();
  }
  if (rawPlain.trim()) {
    plainLyrics = rawPlain.trim();
  }

  if (!syncedLyrics && entry.lyrics !== undefined) {
    if (Array.isArray(entry.lyrics)) {
      const lrcLines = [];
      const plainLines = [];
      for (const line of entry.lyrics) {
        if (Array.isArray(line) && line.length >= 2) {
          const sec = Number(line[0]);
          const txt = String(line[1] || '').trim();
          if (Number.isFinite(sec) && sec >= 0 && txt) {
            lrcLines.push(`${formatSecondsToLrcTag(sec)} ${txt}`);
          } else if (txt) {
            plainLines.push(txt);
          }
        } else if (line && typeof line === 'object') {
          const sec = Number(line.timeSec ?? line.time ?? line.startSec);
          const txt = String(line.text || '').trim();
          if (Number.isFinite(sec) && sec >= 0 && txt) {
            lrcLines.push(`${formatSecondsToLrcTag(sec)} ${txt}`);
          } else if (txt) {
            plainLines.push(txt);
          }
        } else if (typeof line === 'string' && line.trim()) {
          plainLines.push(line.trim());
        }
      }
      if (lrcLines.length > 0) syncedLyrics = lrcLines.join('\n');
      if (!plainLyrics && plainLines.length > 0) plainLyrics = plainLines.join('\n');
    } else if (typeof entry.lyrics === 'string' && entry.lyrics.trim()) {
      const text = entry.lyrics.trim();
      if (/\[\d{1,3}:\d{2}/.test(text)) {
        syncedLyrics = text;
      } else if (!plainLyrics) {
        plainLyrics = text;
      }
    }
  }

  return {
    syncedLyrics,
    plainLyrics,
    hasSynced: syncedLyrics.trim().length > 0
  };
}

export function parsePlaylistJson(input) {
  let parsed = input;
  if (typeof input === 'string') {
    const clean = input.trim();
    if (!clean) {
      throw new Error('Die ausgewählte JSON-Datei ist leer.');
    }
    try {
      parsed = JSON.parse(clean);
    } catch {
      throw new Error('Ungültiges JSON-Format in der Playlist-Datei.');
    }
  }

  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.songs)) {
    throw new Error('Ungültige playlist.json: Erwartet wird { version: 1, songs: [...] }.');
  }

  if (parsed.version !== undefined && Number(parsed.version) !== 1) {
    throw new Error(`Nicht unterstützte Playlist-Version (${parsed.version}). Erwartet wird Version 1.`);
  }

  const songs = [];
  for (const entry of parsed.songs) {
    if (!entry || typeof entry !== 'object') continue;
    const rawSpotifyId = entry.spotifyId ?? entry.spotify_id ?? entry.trackId ?? '';
    const spotifyId = String(rawSpotifyId || '').trim() || null;
    const title = String(entry.title || entry.trackName || entry.name || UNKNOWN_TITLE).trim();
    const artist = String(entry.artist || entry.artistName || UNKNOWN_ARTIST).trim();
    const album = String(entry.album || entry.albumName || '').trim();

    let durationSec = 0;
    if (Number.isFinite(Number(entry.durationSec))) {
      durationSec = Math.max(0, Math.round(Number(entry.durationSec)));
    } else if (Number.isFinite(Number(entry.duration))) {
      durationSec = Math.max(0, Math.round(Number(entry.duration)));
    } else if (Number.isFinite(Number(entry.durationMs))) {
      durationSec = Math.max(0, Math.round(Number(entry.durationMs) / 1000));
    }

    const notes = normalizeNotesArray(entry.notes);
    const { syncedLyrics, plainLyrics, hasSynced } = normalizePlaylistLyrics(entry);

    songs.push({
      spotifyId,
      title,
      artist,
      album,
      durationSec,
      notes,
      syncedLyrics,
      plainLyrics,
      hasSynced,
      source: 'playlist'
    });
  }

  if (songs.length === 0) {
    throw new Error('Die Playlist-Datei enthält keine gültigen Songs.');
  }

  return {
    version: 1,
    songs
  };
}

const UNKNOWN_TITLE = 'Unbekannter Titel';
const UNKNOWN_ARTIST = 'Unbekannter Artist';

/** Ergänzt leere Angaben in target aus source, vorhandene bleiben unverändert. */
function fillMissing(target, source) {
  for (const [key, value] of Object.entries(source)) {
    const isMissing =
      !target[key] ||
      (Array.isArray(target[key]) && target[key].length === 0) ||
      target[key] === UNKNOWN_TITLE ||
      target[key] === UNKNOWN_ARTIST;
    if (isMissing) target[key] = value;
  }
  return target;
}

/**
 * Gleicht Playlist-Songs mit der Bibliothek ab: zuerst über spotifyId, sonst über Titel + Artist,
 * wenn mindestens einer Seite die spotifyId fehlt. Fehlende Angaben überschreiben nichts.
 */
export function mergePlaylistSongs(existing, songs, now = Date.now()) {
  const nameKey = (s) =>
    [s.title, s.artist].map((v) => String(v || '').trim().toLowerCase()).join('\n');
  const library = [...existing];
  const records = [];
  let importedCount = 0;
  let updatedCount = 0;

  songs.forEach((song, idx) => {
    const byId = song.spotifyId ? library.findIndex((s) => s.spotifyId === song.spotifyId) : -1;
    const prevIdx = byId >= 0 || song.title === UNKNOWN_TITLE
      ? byId
      : library.findIndex(
          (s) => !(s.spotifyId && song.spotifyId) && nameKey(s) === nameKey(song)
        );
    const prev = library[prevIdx];

    const record = {
      ...song,
      id: prev?.id ?? (song.spotifyId ? `spotify:${song.spotifyId}` : `playlist:${now}:${idx}`),
      createdAt: prev?.createdAt || now,
      updatedAt: now + idx
    };
    if (prev) {
      fillMissing(record, prev);
      record.hasSynced = Boolean(record.syncedLyrics);
      library[prevIdx] = record;
      updatedCount += 1;
    } else {
      library.push(record);
      importedCount += 1;
    }
    records.push(record);
  });

  return { records, importedCount, updatedCount };
}

// ─── Backup (nur IndexedDB-Daten; API-Key und Spotify-Tokens liegen im localStorage und bleiben außen vor) ───

const BACKUP_APP = 'stimmcoach-backup';

export function parseBackupJson(text) {
  const isRecord = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
  const isNumberOrEmpty = (v) => v === null || v === undefined || Number.isFinite(v);

  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error('Diese Datei ist kein gültiges Backup (kein lesbares JSON).');
  }
  if (!isRecord(data) || data.app !== BACKUP_APP) {
    throw new Error('Diese Datei ist kein StimmCoach-Backup.');
  }
  if (data.version !== 1) {
    throw new Error('Dieses Backup stammt aus einer anderen App-Version und kann nicht gelesen werden.');
  }

  const songsOk =
    Array.isArray(data.songs) &&
    data.songs.every(
      (s) => isRecord(s) && typeof s.id === 'string' && s.id && typeof s.title === 'string'
    );
  const sessionsOk =
    Array.isArray(data.sessions) &&
    data.sessions.every(
      (s) =>
        isRecord(s) &&
        Number.isFinite(s.createdAt) &&
        [s.durationSec, s.stabilityPct, s.saggingPhrases, s.aiScore].every(isNumberOrEmpty) &&
        (!s.aiFeedback ||
          (isRecord(s.aiFeedback) &&
            [s.aiFeedback.strengths, s.aiFeedback.improvements].every((l) => !l || Array.isArray(l))))
    );
  const profileOk =
    data.profile === null ||
    (isRecord(data.profile) &&
      [data.profile.lowMidi, data.profile.passaggioMidi, data.profile.highMidi].every(Number.isFinite));
  if (!songsOk || !sessionsOk || !profileOk) {
    throw new Error('Das Backup ist beschädigt. Es wurde nichts importiert.');
  }

  return {
    songs: data.songs.map((s) => ({ ...s, notes: normalizeNotesArray(s.notes) })),
    sessions: data.sessions,
    profile: data.profile
  };
}

export async function exportBackup() {
  const db = await openDB();
  const tx = db.transaction(['songs', 'sessions', 'profile'], 'readonly');
  const [songs, sessions, profile] = await Promise.all([
    reqToPromise(tx.objectStore('songs').getAll()),
    reqToPromise(tx.objectStore('sessions').getAll()),
    reqToPromise(tx.objectStore('profile').get('default'))
  ]);
  return JSON.stringify({ app: BACKUP_APP, version: 1, songs, sessions, profile: profile || null });
}

/** Führt ein Backup mit den vorhandenen Daten zusammen: Vorhandenes gewinnt, nur Fehlendes wird ergänzt. */
export async function importBackup(text) {
  const backup = parseBackupJson(text);
  const db = await openDB();
  const tx = db.transaction(['songs', 'sessions', 'profile'], 'readwrite');
  const songStore = tx.objectStore('songs');
  const sessionStore = tx.objectStore('sessions');
  const profileStore = tx.objectStore('profile');
  const [localSongs, localSessions, localProfile] = await Promise.all([
    reqToPromise(songStore.getAll()),
    reqToPromise(sessionStore.getAll()),
    reqToPromise(profileStore.get('default'))
  ]);

  let newSongs = 0;
  for (const song of backup.songs) {
    const local =
      localSongs.find((s) => s.id === song.id) ||
      localSongs.find((s) => song.spotifyId && s.spotifyId === song.spotifyId);
    if (local) {
      fillMissing(local, song);
      if (local.syncedLyrics) local.hasSynced = true;
      songStore.put(local);
    } else {
      songStore.put(song);
      newSongs += 1;
    }
  }

  let newSessions = 0;
  for (const { id, ...session } of backup.sessions) {
    // Die id wird je Gerät vergeben, der Zeitstempel in ms kennzeichnet den Take
    const local = localSessions.find((s) => s.createdAt === session.createdAt);
    if (local) {
      // Derselbe Take: fehlen kann nur ein später angefordertes KI-Feedback
      if (!local.aiFeedback && session.aiFeedback) {
        sessionStore.put({ ...local, aiScore: session.aiScore, aiFeedback: session.aiFeedback });
      }
    } else {
      sessionStore.add(session);
      newSessions += 1;
    }
  }

  if (backup.profile?.calibrated && !localProfile?.calibrated) {
    profileStore.put({ ...backup.profile, id: 'default' });
  }

  await txComplete(tx);
  return { newSongs, newSessions };
}

// ─── Song-, Profil- & Session-Speicher ───────────────────────────────────────

export async function cleanupLegacyUltraStarSongs() {
  const db = await openDB();
  const tx = db.transaction(['songs', 'audioBlobs'], 'readwrite');
  const songStore = tx.objectStore('songs');
  const audioStore = tx.objectStore('audioBlobs');
  const all = await reqToPromise(songStore.getAll());

  for (const song of all) {
    const isProtectedPlaylist =
      song.source === 'playlist' ||
      (Array.isArray(song.notes) && song.notes.length > 0 && song.source !== 'ultrastar' && song.source !== 'demo');
    if (isProtectedPlaylist) continue;

    const isLegacy =
      song.source === 'demo' ||
      song.source === 'ultrastar' ||
      song.mode === 'notes' ||
      (!song.syncedLyrics && !song.plainLyrics && typeof song.rawText === 'string');
    if (isLegacy) {
      songStore.delete(song.id);
      audioStore.delete(song.id);
    }
  }

  await txComplete(tx);
}

export async function getAllSongs() {
  const db = await openDB();
  const tx = db.transaction('songs', 'readonly');
  const songs = await reqToPromise(tx.objectStore('songs').getAll());
  return songs.sort((a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0));
}

export async function getSong(id) {
  const db = await openDB();
  const tx = db.transaction('songs', 'readonly');
  return reqToPromise(tx.objectStore('songs').get(id));
}

export async function getSongBySpotifyId(spotifyId) {
  const cleanId = String(spotifyId || '').trim();
  if (!cleanId) return null;
  const db = await openDB();
  const tx = db.transaction('songs', 'readonly');
  const store = tx.objectStore('songs');

  if (store.indexNames.contains('bySpotifyId')) {
    const matches = await reqToPromise(store.index('bySpotifyId').getAll(cleanId));
    if (Array.isArray(matches) && matches.length > 0) {
      return matches[0];
    }
  }

  const all = await reqToPromise(store.getAll());
  return all.find((s) => s.spotifyId === cleanId) || null;
}

export async function saveSong(songRecord) {
  const db = await openDB();
  const tx = db.transaction('songs', 'readwrite');
  const now = Date.now();
  const generatedId =
    songRecord.id ||
    (songRecord.spotifyId
      ? `spotify:${songRecord.spotifyId}`
      : songRecord.lrclibId
        ? `lrclib:${songRecord.lrclibId}`
        : `song:${now}:${Math.random().toString(36).slice(2, 7)}`);
  const record = {
    ...songRecord,
    id: generatedId,
    spotifyId: songRecord.spotifyId ? String(songRecord.spotifyId).trim() : null,
    durationSec: Number.isFinite(Number(songRecord.durationSec))
      ? Math.max(0, Math.round(Number(songRecord.durationSec)))
      : 0,
    notes: Array.isArray(songRecord.notes) ? normalizeNotesArray(songRecord.notes) : [],
    createdAt: songRecord.createdAt || now,
    updatedAt: now
  };
  tx.objectStore('songs').put(record);
  await txComplete(tx);
  return record;
}

export async function importPlaylistPackage(input) {
  const pkg = parsePlaylistJson(input);
  const db = await openDB();
  const tx = db.transaction('songs', 'readwrite');
  const store = tx.objectStore('songs');
  const existing = await reqToPromise(store.getAll());

  const { records, importedCount, updatedCount } = mergePlaylistSongs(existing, pkg.songs);
  records.forEach((record) => store.put(record));

  await txComplete(tx);
  return {
    importedCount,
    updatedCount,
    totalCount: importedCount + updatedCount,
    songs: records
  };
}

/** Löscht den Song und gibt ihn unverändert zurück (für „Rückgängig“). */
export async function deleteSong(id) {
  const db = await openDB();
  const tx = db.transaction(['songs', 'audioBlobs'], 'readwrite');
  const [song, audio] = await Promise.all(
    ['songs', 'audioBlobs'].map((name) => reqToPromise(tx.objectStore(name).get(id)))
  );
  tx.objectStore('songs').delete(id);
  tx.objectStore('audioBlobs').delete(id);
  await txComplete(tx);
  return { song, audio };
}

/** Schreibt einen gelöschten Song samt Zeitstempel zurück. */
export async function restoreSong({ song, audio }) {
  const db = await openDB();
  const tx = db.transaction(['songs', 'audioBlobs'], 'readwrite');
  if (song) tx.objectStore('songs').put(song);
  if (audio) tx.objectStore('audioBlobs').put(audio);
  await txComplete(tx);
}

export async function getVoiceProfile() {
  const db = await openDB();
  const tx = db.transaction('profile', 'readonly');
  return (await reqToPromise(tx.objectStore('profile').get('default'))) || null;
}

export async function saveVoiceProfile(profile) {
  const db = await openDB();
  const tx = db.transaction('profile', 'readwrite');
  const record = {
    ...profile,
    id: 'default',
    calibratedAt: profile.calibratedAt || Date.now()
  };
  tx.objectStore('profile').put(record);
  await txComplete(tx);
  return record;
}

export async function saveTakeSession(session) {
  const db = await openDB();
  const tx = db.transaction('sessions', 'readwrite');
  const store = tx.objectStore('sessions');

  const record = {
    songId: session.songId || null,
    songTitle: session.songTitle || 'Freies Singen',
    songArtist: session.songArtist || '',
    modeLabel: session.modeLabel || 'Singen',
    durationSec: session.durationSec || 0,
    stabilityPct: session.stabilityPct ?? null,
    minNote: session.minNote || '–',
    maxNote: session.maxNote || '–',
    rangeText: session.rangeText || '–',
    saggingPhrases: session.saggingPhrases ?? 0,
    aiScore: session.aiScore ?? null,
    aiFeedback: session.aiFeedback || null,
    createdAt: Date.now()
  };

  const id = await reqToPromise(store.add(record));
  await txComplete(tx);
  return { ...record, id };
}

export async function updateTakeSessionAiFeedback(sessionId, aiFeedback) {
  if (!sessionId || !aiFeedback) return null;
  const db = await openDB();
  const tx = db.transaction('sessions', 'readwrite');
  const store = tx.objectStore('sessions');
  const existing = await reqToPromise(store.get(sessionId));
  if (!existing) {
    await txComplete(tx);
    return null;
  }

  existing.aiScore = typeof aiFeedback.score === 'number' ? aiFeedback.score : null;
  existing.aiFeedback = aiFeedback;
  existing.aiUpdatedAt = Date.now();
  store.put(existing);

  await txComplete(tx);
  return existing;
}

/** Alle gespeicherten Takes, neueste zuerst. */
export async function getAllSessions() {
  const db = await openDB();
  const tx = db.transaction('sessions', 'readonly');
  const all = await reqToPromise(tx.objectStore('sessions').getAll());
  return all.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
}

/** Löscht alle genannten Takes in einer Transaktion und gibt sie unverändert zurück (für „Rückgängig“). */
export async function deleteSessions(ids) {
  const db = await openDB();
  const tx = db.transaction('sessions', 'readwrite');
  const store = tx.objectStore('sessions');
  const records = await Promise.all(ids.map((id) => reqToPromise(store.get(id))));
  for (const id of ids) store.delete(id);
  await txComplete(tx);
  return records.filter(Boolean);
}

/** Schreibt gelöschte Takes mit ursprünglicher id und Zeitstempel zurück. */
export async function restoreSessions(records) {
  const db = await openDB();
  const tx = db.transaction('sessions', 'readwrite');
  const store = tx.objectStore('sessions');
  for (const record of records) store.put(record);
  await txComplete(tx);
}
