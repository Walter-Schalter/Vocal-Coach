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

export async function cleanupLegacyUltraStarSongs() {
  const db = await openDB();
  const tx = db.transaction(['songs', 'audioBlobs'], 'readwrite');
  const songStore = tx.objectStore('songs');
  const audioStore = tx.objectStore('audioBlobs');
  const all = await reqToPromise(songStore.getAll());

  for (const song of all) {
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

export async function saveSong(songRecord) {
  const db = await openDB();
  const tx = db.transaction('songs', 'readwrite');
  const now = Date.now();
  const generatedId =
    songRecord.id ||
    (songRecord.lrclibId
      ? `lrclib:${songRecord.lrclibId}`
      : `song:${now}:${Math.random().toString(36).slice(2, 7)}`);
  const record = {
    ...songRecord,
    id: generatedId,
    createdAt: songRecord.createdAt || now,
    updatedAt: now
  };
  tx.objectStore('songs').put(record);
  await txComplete(tx);
  return record;
}

export async function deleteSong(id) {
  const db = await openDB();
  const tx = db.transaction(['songs', 'audioBlobs'], 'readwrite');
  tx.objectStore('songs').delete(id);
  tx.objectStore('audioBlobs').delete(id);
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
    stabilityPct: session.stabilityPct ?? 0,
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

export async function getRecentSessions(limit = 20) {
  const db = await openDB();
  const tx = db.transaction('sessions', 'readonly');
  const all = await reqToPromise(tx.objectStore('sessions').getAll());
  return all.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)).slice(0, limit);
}

export async function deleteSession(id) {
  const db = await openDB();
  const tx = db.transaction('sessions', 'readwrite');
  tx.objectStore('sessions').delete(id);
  await txComplete(tx);
}
