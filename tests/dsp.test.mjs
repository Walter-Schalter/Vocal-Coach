import test from 'node:test';
import assert from 'node:assert/strict';
import { PitchSmoother, buildPitchRenderModel, pickDisplayNote, followViewportCenter } from '../app.js';

// ─── Echten AudioWorklet-Prozessor in Node ausführen ─────────────────────────

const SR = 48000;
let Processor;
globalThis.sampleRate = SR;
globalThis.currentTime = 0;
globalThis.AudioWorkletProcessor = class {
  constructor() {
    this.port = { postMessage() {}, onmessage: null };
  }
};
globalThis.registerProcessor = (_name, cls) => { Processor = cls; };
await import('../dsp-worklet.js');

function track(durationSec, sampleAt) {
  const proc = new Processor();
  const out = [];
  proc.port.postMessage = (msg) => out.push(msg);
  const block = new Float32Array(128);
  for (let n = 0; n + 128 <= durationSec * SR; n += 128) {
    for (let i = 0; i < 128; i += 1) block[i] = sampleAt(n + i);
    globalThis.currentTime = (n + 128) / SR;
    proc.process([[block]]);
  }
  return out;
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

const SQRT12 = Math.sqrt(12);
const NOISES = {
  white: (rnd) => () => (rnd() - 0.5) * SQRT12,
  pink: (rnd) => {
    // Paul-Kellet-Filter, grob auf RMS 1 normiert
    let a = 0; let b = 0; let c = 0;
    return () => {
      const w = (rnd() - 0.5) * SQRT12;
      a = 0.99765 * a + w * 0.099046;
      b = 0.963 * b + w * 0.2965164;
      c = 0.57 * c + w * 1.0526913;
      return (a + b + c + w * 0.1848) / 2.6;
    };
  }
};
const rmsOf = (db) => Math.pow(10, db / 20);

/** Stimme: 12 abfallende Obertöne (RMS = db) plus Hauch mit angegebenem Rauschabstand. */
function voice(midiAt, db, snrDb, seed = 1) {
  const noise = NOISES.white(seededRandom(seed));
  let phase = 0;
  const amps = Array.from({ length: 12 }, (_, h) => 1 / (h + 1));
  const scale = Math.SQRT2 / Math.hypot(...amps);
  return (n) => {
    phase += (2 * Math.PI * 440 * Math.pow(2, (midiAt(n / SR) - 69) / 12)) / SR;
    let s = 0;
    for (let h = 0; h < amps.length; h += 1) s += amps[h] * Math.sin(phase * (h + 1) + h);
    return rmsOf(db) * (s * scale + (snrDb === null ? 0 : rmsOf(-snrDb) * noise()));
  };
}

const voicedPct = (out) => (100 * out.filter((f) => f.voiced).length) / out.length;

test('B5: leises Singen bei -55 dBFS wird erkannt', () => {
  assert.ok(voicedPct(track(1, voice(() => 57, -55, 20))) >= 90);
});

test('B5: Stille und leises Raumrauschen bleiben stimmlos', () => {
  assert.equal(voicedPct(track(2, () => 0)), 0);
  for (const [name, make] of Object.entries(NOISES)) {
    for (const db of [-65, -58, -50, -42]) {
      const noise = make(seededRandom(7));
      const pct = voicedPct(track(4, () => rmsOf(db) * noise()));
      assert.equal(pct, 0, `${name} ${db} dBFS: ${pct} %`);
    }
  }
});

test('B5/B6: nach dem Ton hält Rauschen die Anzeige nicht am Leben', () => {
  const sung = voice(() => 57, -30, 20);
  const noise = NOISES.pink(seededRandom(3));
  const out = track(3, (n) => (n < SR ? sung(n) : rmsOf(-50) * noise()));
  assert.equal(out.filter((f) => f.voiced && f.timestamp > 1.15).length, 0);
});

test('B6: hauchige Stimme bleibt nach klarem Einsatz verfolgt', () => {
  for (const midi of [45, 52, 60, 67]) {
    const clear = voice(() => midi, -30, 25);
    const breathy = voice(() => midi, -30, -1);
    const out = track(2.5, (n) => (n < SR / 2 ? clear(n) : breathy(n))).filter((f) => f.timestamp > 0.6);
    const pct = voicedPct(out);
    assert.ok(pct >= 90, `MIDI ${midi}: ${pct} %`);
    assert.ok(out.filter((f) => f.voiced).every((f) => Math.abs(f.midi - midi) < 0.7), `MIDI ${midi}`);
  }
});

test('B6: keine Oktavfehler von MIDI 40 bis 82, klar und hauchig', () => {
  for (let midi = 40; midi <= 82; midi += 1) {
    for (const snr of [null, 3, -1]) {
      const clear = voice(() => midi, -25, 25);
      const sung = voice(() => midi, -25, snr, midi);
      const wrong = track(0.8, (n) => (n < SR * 0.3 ? clear(n) : sung(n)))
        .filter((f) => f.voiced && Math.abs(f.midi - midi) > 1);
      assert.equal(wrong.length, 0, `MIDI ${midi}, SNR ${snr}: ${wrong[0]?.midi}`);
    }
  }
});

// ─── Anzeige-Logik ───────────────────────────────────────────────────────────

const render = (frames) => {
  const trail = frames.map((f) => (f.voiced ? { ts: f.timestamp * 1000, midi: f.midi } : { ts: f.timestamp * 1000, break: true }));
  return buildPitchRenderModel(trail, trail.at(-1).ts);
};

test('B10: neue Note ist nach <= 140 ms erreicht (auf 25 ct genau)', () => {
  for (const step of [1, 2, 3, 4, 5, -2, -5]) {
    for (const t0 of [1, 1.005, 1.01, 1.015]) {
      const out = track(1.6, voice((t) => (t < t0 ? 57 : 57 + step), -25, 25));
      const pts = render(out).segments.flat();
      const lastOff = pts.filter((p) => Math.abs(p.midi - 57 - step) > 0.25).at(-1);
      const reachedMs = lastOff.ts + 20 - t0 * 1000;
      assert.ok(reachedMs <= 140, `${step} Halbtöne: ${reachedMs} ms`);
    }
  }
});

test('B10: gehaltener Ton bleibt so ruhig wie bisher (alpha 0,20)', () => {
  const rnd = seededRandom(5);
  const smoother = new PitchSmoother();
  let old = null;
  for (let i = 0; i < 200; i += 1) {
    const raw = 60 + (rnd() - 0.5) * 0.3;
    old = old === null ? raw : old + 0.2 * (raw - old);
    assert.ok(Math.abs(smoother.push(raw, i * 20).midi - old) < 1e-9);
  }
});

test('B7: Lücken bis 250 ms werden nur bei <= 4 Halbtönen überbrückt', () => {
  const trail = (gapMs, jump) => [
    { ts: 0, midi: 60 }, { ts: 20, midi: 60 }, { ts: 40, break: true },
    { ts: 20 + gapMs, midi: 60 + jump }, { ts: 40 + gapMs, midi: 60 + jump }
  ];
  assert.equal(buildPitchRenderModel(trail(240, 3), 400).bridges.length, 1);
  assert.equal(buildPitchRenderModel(trail(280, 0), 400).bridges.length, 0);
  assert.equal(buildPitchRenderModel(trail(240, 5), 400).bridges.length, 0);
});

test('B8: Notenanzeige springt erst jenseits von 65 ct um', () => {
  assert.equal(pickDisplayNote(60.4, null), 60);
  assert.equal(pickDisplayNote(60.6, 60), 60);
  assert.equal(pickDisplayNote(60.7, 60), 61);
  assert.equal(pickDisplayNote(60.45, 61), 61);
});

test('B9: Ausschnitt steht still, bis die Stimme 3 Halbtöne vor dem Rand ist', () => {
  assert.equal(followViewportCenter(61.9, 56), 56);
  assert.equal(followViewportCenter(64, 56), 58);
  assert.equal(followViewportCenter(48, 56), 54);
});
