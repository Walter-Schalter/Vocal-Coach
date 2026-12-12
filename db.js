/* IndexedDB-Wrapper für StimmCoach – strikt isolierte Datenbank 'vocal-coach-db' */

const DB_NAME = 'vocal-coach-db';
const DB_VERSION = 1;

let dbPromise = null;

export function openDB() {
  if (dbPromise) return dbPromise;

  dbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);

    request.onupgradeneeded = (event) => {
      const db = event.target.result;

      if (!db.objectStoreNames.contains('songs')) {
        db.createObjectStore('songs', { keyPath: 'id' });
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

function buildSongRecord(entry, parsed) {
  return {
    id: entry.id,
    mode: parsed.mode || 'notes',
    source: entry.isDemo ? 'demo' : 'ultrastar',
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
    rawText: entry.rawText,
    isDemo: Boolean(entry.isDemo),
    octaveOverride: entry.octaveOverride ?? null,
    bestScore: entry.bestScore ?? null,
    playCount: entry.playCount ?? 0,
    hasAudio: Boolean(entry.hasAudio),
    audioName: entry.audioName || '',
    createdAt: entry.createdAt || Date.now(),
    updatedAt: Date.now()
  };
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

export async function saveSong(songRecord) {
  const db = await openDB();
  const tx = db.transaction('songs', 'readwrite');
  const record = {
    ...songRecord,
    updatedAt: Date.now()
  };
  tx.objectStore('songs').put(record);
  await txComplete(tx);
  return record;
}

export async function updateSongOctave(id, octaveOverride) {
  const db = await openDB();
  const tx = db.transaction('songs', 'readwrite');
  const store = tx.objectStore('songs');
  const existing = await reqToPromise(store.get(id));
  if (!existing) {
    await txComplete(tx);
    return null;
  }
  existing.octaveOverride = octaveOverride;
  existing.updatedAt = Date.now();
  store.put(existing);
  await txComplete(tx);
  return existing;
}

export async function deleteSong(id) {
  const db = await openDB();
  const tx = db.transaction(['songs', 'audioBlobs', 'sessions'], 'readwrite');
  tx.objectStore('songs').delete(id);
  tx.objectStore('audioBlobs').delete(id);

  const sessionStore = tx.objectStore('sessions');
  const index = sessionStore.index('bySongId');
  const cursorReq = index.openKeyCursor(IDBKeyRange.only(id));
  await new Promise((resolve, reject) => {
    cursorReq.onsuccess = (event) => {
      const cursor = event.target.result;
      if (cursor) {
        sessionStore.delete(cursor.primaryKey);
        cursor.continue();
      } else {
        resolve();
      }
    };
    cursorReq.onerror = () => reject(cursorReq.error);
  });

  await txComplete(tx);
}

export async function seedDemoSongsIfNeeded(demoEntries, parserFn) {
  const existing = await getAllSongs();
  let alreadySeeded = false;
  try {
    alreadySeeded = localStorage.getItem('vc_demos_seeded') === '1';
  } catch {
    alreadySeeded = false;
  }

  if (existing.length > 0 || alreadySeeded) {
    return existing;
  }

  return restoreDemoSongs(demoEntries, parserFn);
}

export async function restoreDemoSongs(demoEntries, parserFn) {
  const db = await openDB();
  const tx = db.transaction('songs', 'readwrite');
  const store = tx.objectStore('songs');

  for (const entry of demoEntries) {
    const existing = await reqToPromise(store.get(entry.id));
    if (!existing) {
      const parsed = parserFn(entry.rawText);
      store.put(buildSongRecord(entry, parsed));
    }
  }
  await txComplete(tx);

  try {
    localStorage.setItem('vc_demos_seeded', '1');
  } catch {
    // Ignorieren, falls localStorage deaktiviert ist
  }

  return getAllSongs();
}

export async function saveSongAudio(songId, fileBlob, fileName) {
  const db = await openDB();
  const tx = db.transaction(['audioBlobs', 'songs'], 'readwrite');
  tx.objectStore('audioBlobs').put({
    songId,
    blob: fileBlob,
    fileName: fileName || 'Instrumental',
    mimeType: fileBlob.type || 'audio/mpeg',
    savedAt: Date.now()
  });

  const songStore = tx.objectStore('songs');
  const song = await reqToPromise(songStore.get(songId));
  if (song) {
    song.hasAudio = true;
    song.audioName = fileName || 'Instrumental';
    song.updatedAt = Date.now();
    songStore.put(song);
  }

  await txComplete(tx);
}

export async function getSongAudio(songId) {
  const db = await openDB();
  const tx = db.transaction('audioBlobs', 'readonly');
  return reqToPromise(tx.objectStore('audioBlobs').get(songId));
}

export async function deleteSongAudio(songId) {
  const db = await openDB();
  const tx = db.transaction(['audioBlobs', 'songs'], 'readwrite');
  tx.objectStore('audioBlobs').delete(songId);
  const songStore = tx.objectStore('songs');
  const song = await reqToPromise(songStore.get(songId));
  if (song) {
    song.hasAudio = false;
    song.audioName = '';
    song.updatedAt = Date.now();
    songStore.put(song);
  }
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

export async function saveSessionResult(session) {
  const db = await openDB();
  const tx = db.transaction(['sessions', 'songs'], 'readwrite');
  const sessionStore = tx.objectStore('sessions');
  const songStore = tx.objectStore('songs');

  const sessionRecord = {
    ...session,
    createdAt: Date.now()
  };
  sessionStore.add(sessionRecord);

  let isNewHighscore = false;
  let bestScore = session.overallScore;

  if (session.songId) {
    const song = await reqToPromise(songStore.get(session.songId));
    if (song) {
      const prevBest = typeof song.bestScore === 'number' ? song.bestScore : -1;
      if (session.overallScore > prevBest) {
        song.bestScore = session.overallScore;
        isNewHighscore = true;
      }
      bestScore = song.bestScore;
      song.playCount = (song.playCount || 0) + 1;
      song.updatedAt = Date.now();
      songStore.put(song);
    }
  }

  await txComplete(tx);
  return { isNewHighscore, bestScore };
}

export async function getRecentSessions(limit = 15) {
  const db = await openDB();
  const tx = db.transaction('sessions', 'readonly');
  const all = await reqToPromise(tx.objectStore('sessions').getAll());
  return all.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)).slice(0, limit);
}

export async function getSongSessions(songId, limit = 10) {
  const db = await openDB();
  const tx = db.transaction('sessions', 'readonly');
  const index = tx.objectStore('sessions').index('bySongId');
  const matches = await reqToPromise(index.getAll(IDBKeyRange.only(songId)));
  return matches.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)).slice(0, limit);
}
