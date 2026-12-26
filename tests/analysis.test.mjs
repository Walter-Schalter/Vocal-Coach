import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as app from '../app.js';
import * as db from '../db.js';
import * as ai from '../ai-coach.js';

// ─── Synthetische Tonhöhen-Frames (50 fps, midi mit der früheren EMA geglättet wie in der App) ───

const FRAME_MS = 20;

function frames(durationSec, midiAt, startMs = 0) {
  let ema = null;
  return Array.from({ length: Math.round(durationSec * 50) }, (_, i) => {
    const rawMidi = midiAt(i / 50, i);
    ema = ema === null ? rawMidi : ema + 0.2 * (rawMidi - ema);
    return { voiced: true, rawMidi, midi: ema, timestamp: startMs + i * FRAME_MS };
  });
}

function silence(durationSec, startMs) {
  return Array.from({ length: Math.round(durationSec * 50) }, (_, i) => ({
    voiced: false, rawMidi: null, midi: null, timestamp: startMs + i * FRAME_MS
  }));
}

function analyze(list) {
  const analyzer = new app.TakeAnalyzer();
  list.forEach((f) => analyzer.pushFrame(f));
  return analyzer.getSummary(list.at(-1).timestamp);
}

function seededRandom(seed) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const vibrato = (base, cents, hz) => (t) => base + (cents / 100) * Math.sin(2 * Math.PI * hz * t);
const SCALE = [60, 62, 64, 65, 67, 65, 64, 60];

// ─── A1: Ton-Stabilität ──────────────────────────────────────────────────────

test('A1: ruhiger Ton >= 95 %', () => {
  assert.ok(analyze(frames(4, () => 60)).stabilityPct >= 95);
  const rnd = seededRandom(1);
  assert.ok(analyze(frames(4, () => 60 + (rnd() - 0.5) * 0.2)).stabilityPct >= 95);
});

test('A1: saubere Melodie >= 90 %, auch mit kurzen Schleifern', () => {
  const step = (t) => SCALE[Math.min(7, Math.floor(t / 0.5))];
  const glide = (t) => {
    const i = Math.min(7, Math.floor(t / 0.5));
    const k = Math.min(1, (t - i * 0.5) / 0.08);
    return i === 0 ? SCALE[0] : SCALE[i - 1] + (SCALE[i] - SCALE[i - 1]) * k;
  };
  assert.ok(analyze(frames(4, step)).stabilityPct >= 90);
  assert.ok(analyze(frames(4, glide)).stabilityPct >= 90);
});

test('A1: Vibrato ±30 ct bei 5,5 Hz >= 85 %', () => {
  assert.ok(analyze(frames(4, vibrato(60, 30, 5.5))).stabilityPct >= 85);
});

test('A1: Wackeln um ±1 Halbton bei 3 Hz < 50 %', () => {
  assert.ok(analyze(frames(4, vibrato(60, 100, 3))).stabilityPct < 50);
});

test('A1: Zufalls-Drift und gleichmäßiges Wegdriften < 50 %', () => {
  for (const stepCents of [20, 30, 50]) {
    const scores = Array.from({ length: 30 }, (_, i) => {
      const rnd = seededRandom(i + 1);
      let midi = 60;
      return analyze(frames(6, () => (midi += (rnd() - 0.5) * 2 * (stepCents / 100)))).stabilityPct;
    });
    const mean = scores.reduce((a, b) => a + b, 0) / scores.length;
    assert.ok(mean < 50, `Schritt ±${stepCents} ct: ${mean} %`);
  }
  for (const centsPerSec of [50, 100, 150, 300]) {
    const pct = analyze(frames(6, (t) => 60 + (centsPerSec / 100) * t)).stabilityPct;
    assert.ok(pct < 50, `${centsPerSec} ct/s: ${pct} %`);
  }
});

/** Sprech-ähnlich: kurze Silben mit ständig gleitender Tonhöhe und Konsonanten-Pausen. */
function speech(durationSec, seed) {
  const rnd = seededRandom(seed);
  const out = [];
  while (out.length < durationSec * 50) {
    const start = 48 + rnd() * 8;
    const slope = (rnd() < 0.5 ? -1 : 1) * (10 + rnd() * 10);
    out.push(...frames(0.12 + rnd() * 0.15, (t) => start + slope * t, out.length * FRAME_MS));
    out.push(...silence(0.1, out.length * FRAME_MS));
  }
  return out;
}

test('Stabilität: gesprochen, zu kurz oder still = null statt Zufallswert', () => {
  for (let seed = 1; seed <= 20; seed += 1) {
    assert.equal(analyze(speech(10, seed)).stabilityPct, null);
  }
  assert.equal(analyze(frames(1.5, () => 60)).stabilityPct, null);
  assert.equal(analyze(silence(3, 0)).stabilityPct, null);
  assert.ok(analyze(frames(2.5, () => 60)).stabilityPct >= 95);
});

test('Stabilität: null erscheint als „–“ mit Hinweis und fehlt im KI-Prompt', () => {
  assert.equal(app.formatStability(null), '– (Zu wenig gehaltene Töne)');
  assert.equal(app.formatStability(0), '0 %');
  const prompt = (stabilityPct) => ai.buildCoachPrompts({ stats: { durationSec: 9, stabilityPct } }).userPrompt;
  assert.doesNotMatch(prompt(null), /Stabilität|null/);
  assert.match(prompt(88), /Ton-Stabilität 88 %/);
});

test('Tonumfang: einzelne Fehlmessungen zählen nicht, kurze saubere Noten schon', () => {
  const glitched = (t, i) => (i === 50 ? 72 : i === 90 || i === 91 ? 41 : 60);
  assert.equal(analyze(frames(3, glitched)).rangeText, 'C4 – C4');

  const melody = frames(1.6, (t) => SCALE[Math.min(7, Math.floor(t / 0.2 + 1e-9))]);
  assert.equal(analyze(melody).rangeText, 'C4 – G4');
  const single = [...frames(1, () => 60), ...silence(0.2, 1000), ...frames(0.2, () => 69, 1200)];
  assert.equal(analyze(single).rangeText, 'C4 – A4');
  assert.equal(analyze(frames(3, vibrato(60, 60, 5.5))).minNote, 'C4');
});

// ─── A2: Abgesackte Phrasenenden ─────────────────────────────────────────────

const phraseSags = (dur, midiAt) =>
  analyze([...frames(dur, midiAt), ...silence(0.4, dur * 1000)]).saggingPhrases;

test('A2: Phrase 60-62-60 sackt nicht ab', () => {
  assert.equal(phraseSags(1.5, (t) => [60, 62, 60][Math.floor(t / 0.5)]), 0);
  assert.equal(phraseSags(1, (t) => (t < 0.5 ? 61 : 60)), 0);
});

test('A2: letzter Ton rutscht 50 ct ab = 1, mit und ohne Stille danach', () => {
  const slide = (t) => 60 - 0.5 * Math.max(0, Math.min(1, (t - 1) / 0.3));
  assert.equal(phraseSags(1.3, slide), 1);
  assert.equal(phraseSags(1.6, slide), 1);
  assert.equal(phraseSags(2.5, slide), 1);
  assert.equal(analyze(frames(1.3, slide)).saggingPhrases, 1);
});

test('A2: ruhiges Ende und Vibrato sind kein Absacken', () => {
  assert.equal(phraseSags(1.5, () => 60), 0);
  for (let dur = 1; dur < 1.3; dur += 0.02) {
    assert.equal(phraseSags(dur, vibrato(60, 30, 5.5)), 0);
  }
});

// ─── A3: Kalibrierung ────────────────────────────────────────────────────────

test('A3: Glide endet erst durch „Fertig“ oder nach 10 s und nimmt den letzten Ton', () => {
  const collector = new app.CalibrationCollector(2);
  const glide = frames(4, (t) => 52 + 3 * t);
  assert.ok(glide.every((f) => collector.pushFrame(f) === false));
  silence(1, 4000).forEach((f) => collector.pushFrame(f));
  assert.ok(Math.abs(collector.getResultMidi() - 64) <= 1);

  const endless = new app.CalibrationCollector(2);
  const doneAt = frames(12, () => 60).find((f) => endless.pushFrame(f)).timestamp;
  assert.equal(doneAt, 10000);
});

test('A3: Schritt 1 und 3 sammeln ~2,5 s gesungenen Ton', () => {
  for (const step of [1, 3]) {
    const collector = new app.CalibrationCollector(step);
    const doneAt = frames(5, () => 48).find((f) => collector.pushFrame(f)).timestamp;
    assert.ok(doneAt >= 2400 && doneAt <= 2600, `${doneAt} ms`);
    assert.equal(collector.getResultMidi(), 48);
  }
  assert.equal(new app.CalibrationCollector(2).getResultMidi(), null);
});

test('A3: nur alte kalibrierte Profile brauchen eine Neumessung', () => {
  assert.equal(app.needsRecalibration({ calibrated: true, passaggioMidi: 57 }), true);
  assert.equal(app.needsRecalibration({ calibrated: true, calVersion: 2 }), false);
  assert.equal(app.needsRecalibration({ calibrated: false }), false);
});

// ─── A4: Halteton ────────────────────────────────────────────────────────────

function runDrill(list) {
  const drill = new app.HoldToneDrill();
  list.forEach((f) => drill.pushFrame(f));
  return drill.getState();
}

test('A4: Schleifer von 1 Halbton unten, dann ruhiger Ton = geschafft', () => {
  for (const scoopSec of [0.1, 0.3, 0.6]) {
    const st = runDrill(frames(6, (t) => 59 + Math.min(1, t / scoopSec)));
    assert.equal(st.completions, 1);
    assert.ok(Math.abs(st.targetMidi - 60) < 0.15);
  }
});

test('A4: Vibrato ±30 ct besteht, Wackeln und Drift nicht', () => {
  assert.equal(runDrill(frames(6, vibrato(60, 30, 5.5))).completions, 1);
  assert.equal(runDrill(frames(10, vibrato(60, 100, 3))).completions, 0);
  assert.equal(runDrill(frames(10, (t) => 60 + 0.2 * t)).completions, 0);
});

test('A4: neuer Ton wird neuer Zielton', () => {
  const st = runDrill(frames(7, (t) => (t < 1 ? 60 : 64)));
  assert.equal(st.completions, 1);
  assert.ok(Math.abs(st.targetMidi - 64) < 0.05);
});

test('A4: mehrere Erfolge pro Aufnahme', () => {
  const st = runDrill([
    ...frames(6, () => 60),
    ...silence(1, 6000),
    ...frames(6, () => 57, 7000)
  ]);
  assert.equal(st.completions, 2);
});

// ─── C16: Playlist-Import ────────────────────────────────────────────────────

const importSongs = (existing, songs) =>
  db.mergePlaylistSongs(existing, db.parsePlaylistJson({ version: 1, songs }).songs, 1000);

test('C16: leere Angaben überschreiben vorhandenen Text und Noten nicht', () => {
  const old = {
    id: 'spotify:x', spotifyId: 'x', title: 'Lied', artist: 'Band', album: 'Album', durationSec: 200,
    notes: [[1, 2, 60]], syncedLyrics: '[00:01.00] la', plainLyrics: 'la', hasSynced: true, createdAt: 5
  };
  const { records, updatedCount } = importSongs([old], [{ spotifyId: 'x', title: 'Lied neu', artist: 'Band' }]);
  assert.equal(updatedCount, 1);
  const { updatedAt, source, ...rest } = records[0];
  assert.deepEqual(rest, { ...old, title: 'Lied neu' });

  const next = importSongs([old], [{ spotifyId: 'x', title: 'Lied', artist: 'Band', notes: [[3, 4, 62]] }]).records[0];
  assert.deepEqual(next.notes, [[3, 4, 62]]);
  assert.equal(next.syncedLyrics, old.syncedLyrics);
});

test('C16: Songs ohne spotifyId werden über Titel + Artist erkannt', () => {
  const lib = [
    { id: 'lrclib:1', spotifyId: null, title: 'Lied', artist: 'Band', plainLyrics: 'la' },
    { id: 'spotify:y', spotifyId: 'y', title: 'Anderes', artist: 'Band' }
  ];
  const res = importSongs(lib, [
    { title: ' lied ', artist: 'BAND' },
    { title: 'Anderes', artist: 'Band' },
    { title: 'Anderes', artist: 'Band', spotifyId: 'z' },
    { title: 'Lied', artist: 'Andere Band' },
    { title: 'Lied', artist: 'Andere Band' }
  ]);
  assert.deepEqual(res.records.slice(0, 3).map((r) => r.id), ['lrclib:1', 'spotify:y', 'spotify:z']);
  assert.equal(res.records[0].plainLyrics, 'la');
  assert.equal(res.records[1].spotifyId, 'y');
  assert.equal(res.records[3].id, res.records[4].id);
  assert.equal(res.importedCount, 2);
  assert.equal(res.updatedCount, 3);
});

// ─── D17: KI-Antwort ─────────────────────────────────────────────────────────

test('D17: fehlende Angaben werden nicht erfunden', () => {
  const empty = { score: null, strengths: [], improvements: [], nextExercise: '' };
  assert.deepEqual(ai.parseCoachResponse('{"summary":"Gut."}'), { ...empty, summary: 'Gut.' });
  assert.deepEqual(ai.parseCoachResponse('{"strengths":["Ruhig"]}'), {
    ...empty, summary: '', strengths: ['Ruhig']
  });
  assert.deepEqual(ai.parseCoachResponse('Nur Fließtext, Stabilität 90 %.'), {
    ...empty, summary: 'Nur Fließtext, Stabilität 90 %.'
  });
});

test('D17: vorhandene Angaben bleiben erhalten', () => {
  const full = { score: 0, summary: 's', strengths: ['a'], improvements: ['b'], nextExercise: 'c' };
  assert.deepEqual(ai.parseCoachResponse('```json\n' + JSON.stringify(full) + '\n```'), full);
  assert.equal(ai.parseCoachResponse('{"score":"85","summary":"s"}').score, 85);
  assert.equal(ai.parseCoachResponse('Insgesamt 72/100.').score, 72);
});

test('D17: fehlender Score erscheint als „–“', () => {
  assert.equal(app.formatAiScore(null, ' Pkt'), '–');
  assert.equal(app.formatAiScore(undefined), '–');
  assert.equal(app.formatAiScore(0, ' Pkt'), '0 Pkt');
  assert.equal(app.formatAiScore(85), '85');
});

test('Update: Versionsnummer ist aus der echten sw.js lesbar', () => {
  const source = readFileSync(new URL('../sw.js', import.meta.url), 'utf8');
  assert.match(app.parseAppVersion(source), /^\d+$/);
  assert.equal(app.parseAppVersion('Not Found'), null);
});
