import test from 'node:test';
import assert from 'node:assert/strict';
import { stores } from './fake-indexeddb.mjs';
import * as db from '../db.js';

globalThis.localStorage = {
  getItem: (key) => `GEHEIM-${key}`,
  setItem() {},
  removeItem() {}
};

const clearAll = () => Object.values(stores).forEach((store) => store.clear());
const content = async () => {
  const { songs, sessions, profile } = JSON.parse(await db.exportBackup());
  return { songs, profile, sessions: sessions.map(({ id, ...rest }) => rest) };
};

const feedback = { score: 80, summary: 's', strengths: ['a'], improvements: [], nextExercise: '' };

async function fill() {
  clearAll();
  await db.saveSong({ id: 'lrclib:1', title: 'Lied', artist: 'Band', plainLyrics: 'la', notes: [[1, 2, 60]] });
  await db.saveSong({ id: 'lrclib:2', title: 'Lied', artist: 'Band', plainLyrics: 'live' });
  await db.saveVoiceProfile({ calibrated: true, calVersion: 2, lowMidi: 45, passaggioMidi: 57, highMidi: 67 });
  await db.saveTakeSession({ songTitle: 'Lied', stabilityPct: 90, aiScore: 80, aiFeedback: feedback });
}

test('Backup: Export und Import auf leerem Gerät ergeben dieselben Daten', async () => {
  await fill();
  const before = await content();
  const file = await db.exportBackup();
  assert.doesNotMatch(file, /GEHEIM|gemini_api_key|spotify_tokens/);

  clearAll();
  assert.deepEqual(await db.importBackup(file), { newSongs: 2, newSessions: 1 });
  assert.deepEqual(await content(), before);

  assert.deepEqual(await db.importBackup(file), { newSongs: 0, newSessions: 0 });
  assert.deepEqual(await content(), before);
});

test('Backup: vorhandene Daten bleiben, nur Fehlendes wird ergänzt', async () => {
  await fill();
  const file = await db.exportBackup();
  clearAll();
  await db.saveSong({ id: 'lrclib:1', title: 'Mein Titel', artist: 'Band', plainLyrics: 'neu' });
  await db.saveSong({ id: 'eigener', title: 'Nur hier', artist: 'X' });
  await db.saveVoiceProfile({ calibrated: true, calVersion: 2, lowMidi: 50, passaggioMidi: 60, highMidi: 72 });
  stores.sessions.set(1, { id: 1, createdAt: 5, songTitle: 'Alt' }); // gleiche id wie im Backup

  await db.importBackup(file);
  assert.deepEqual([...stores.songs.keys()].sort(), ['eigener', 'lrclib:1', 'lrclib:2']);
  const song = stores.songs.get('lrclib:1');
  assert.equal(song.title, 'Mein Titel');
  assert.equal(song.plainLyrics, 'neu');
  assert.deepEqual(song.notes, [[1, 2, 60]]);
  assert.equal(stores.profile.get('default').lowMidi, 50);
  assert.equal(stores.sessions.size, 2);
  assert.equal(stores.sessions.get(1).songTitle, 'Alt');
});

test('Backup: ungültige Dateien werden abgelehnt und ändern nichts', async () => {
  await fill();
  const before = await content();
  const valid = JSON.parse(await db.exportBackup());
  const bad = [
    'kein json',
    'null',
    '{"version":1,"songs":[]}',
    JSON.stringify({ ...valid, version: 2 }),
    JSON.stringify({ ...valid, songs: [{ title: 'ohne id' }] }),
    JSON.stringify({ ...valid, sessions: undefined }),
    JSON.stringify({ ...valid, sessions: [{ createdAt: 1, stabilityPct: '<img src=x>' }] }),
    JSON.stringify({ ...valid, profile: { calibrated: true } })
  ];
  for (const text of bad) {
    await assert.rejects(db.importBackup(text), /Backup/, text);
  }
  assert.deepEqual(await content(), before);
});

test('Backup: fehlende Stabilität (null) wird nirgends zu 0', async () => {
  clearAll();
  const saved = await db.saveTakeSession({ songTitle: 'Schnell', stabilityPct: null });
  assert.equal(saved.stabilityPct, null);
  const file = await db.exportBackup();
  clearAll();
  await db.importBackup(file);
  assert.equal([...stores.sessions.values()][0].stabilityPct, null);

  // Auch ein abweichendes Backup desselben Takes überschreibt null nicht, KI-Feedback kommt dazu
  const other = JSON.parse(file);
  Object.assign(other.sessions[0], { stabilityPct: 0, aiScore: 80, aiFeedback: feedback });
  await db.importBackup(JSON.stringify(other));
  const [session] = stores.sessions.values();
  assert.equal(session.stabilityPct, null);
  assert.equal(session.aiScore, 80);
});

test('Song löschen: Rückgängig stellt Song samt Ton identisch her', async () => {
  await fill();
  const before = stores.songs.get('lrclib:1');
  stores.audioBlobs.set('lrclib:1', { id: 'lrclib:1', blob: 'ton' });

  const deleted = await db.deleteSong('lrclib:1');
  assert.equal(stores.songs.has('lrclib:1'), false);
  assert.equal(stores.audioBlobs.has('lrclib:1'), false);

  await db.restoreSong(deleted);
  assert.deepEqual(stores.songs.get('lrclib:1'), before);
  assert.deepEqual(stores.audioBlobs.get('lrclib:1'), { id: 'lrclib:1', blob: 'ton' });
});
