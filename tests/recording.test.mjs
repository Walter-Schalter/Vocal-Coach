import test from 'node:test';
import assert from 'node:assert/strict';
import { stores } from './fake-indexeddb.mjs';
import { getAllSessions, deleteSessions, restoreSessions, saveTakeSession, updateTakeSessionAiFeedback } from '../db.js';

// ─── Kleinster Browser-Ersatz, um die echte App in Node zu bedienen ──────────

const wait = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

class FakeElement {
  constructor() {
    this.listeners = {};
    this.dataset = {};
    this.style = {};
    this.textContent = '';
    this.innerHTML = '';
    this.hidden = true;
    this.classList = { add() {}, remove() {}, toggle() {} };
  }

  addEventListener(type, fn) { this.listeners[type] = fn; }
  click() { this.listeners.click?.({ target: this }); }
  setAttribute() {}
  focus() {}
  pause() {}
  removeAttribute() {}
  querySelectorAll() { return []; }
  getBoundingClientRect() { return { width: 0, height: 0 }; }
  getContext() { return null; }
}

const elements = new Map();
const el = (selector) => {
  if (!elements.has(selector)) elements.set(selector, new FakeElement());
  return elements.get(selector);
};
const navButtons = ['sing', 'songs', 'history'].map((tab) => {
  const btn = new FakeElement();
  btn.dataset.tab = tab;
  return btn;
});

const streams = [];
let micDenied = false;
const liveStreams = () => streams.filter((s) => s.live).length;
const node = () => ({ connect() {}, disconnect() {}, port: {}, gain: {} });

globalThis.document = {
  visibilityState: 'visible',
  querySelector: el,
  querySelectorAll: (sel) => (sel.startsWith('.nav-btn') ? navButtons : []),
  addEventListener() {}
};
globalThis.window = {
  addEventListener() {},
  location: { search: '', origin: '', pathname: '' },
  AudioContext: class {
    constructor() {
      this.state = 'running';
      this.audioWorklet = { addModule: () => wait(5) };
    }

    createMediaStreamSource() { return node(); }
    createGain() { return node(); }
    async close() { this.state = 'closed'; }
  }
};
let worklet;
globalThis.AudioWorkletNode = class { constructor() { worklet = node(); return worklet; } };
globalThis.MediaRecorder = class {
  static isTypeSupported() { return true; }
  start() { this.state = 'recording'; this.ondataavailable({ data: new Blob(['x']) }); }
  stop() { this.state = 'inactive'; setTimeout(() => this.onstop()); }
};
globalThis.requestAnimationFrame = () => 0;
globalThis.localStorage = {
  data: { vc_onboarding_skipped: '1' },
  getItem(k) { return this.data[k] ?? null; },
  setItem(k, v) { this.data[k] = v; },
  removeItem(k) { delete this.data[k]; }
};
URL.createObjectURL = () => 'blob:test';
URL.revokeObjectURL = () => {};
Object.defineProperty(globalThis, 'navigator', {
  configurable: true,
  value: {
    mediaDevices: {
      enumerateDevices: async () => [],
      getUserMedia: async () => {
        await wait(5);
        if (micDenied) throw Object.assign(new Error('Permission denied'), { name: 'NotAllowedError' });
        const stream = {
          live: true,
          getTracks: () => [{ stop() { stream.live = false; } }],
          getAudioTracks: () => [{ readyState: stream.live ? 'live' : 'ended' }]
        };
        streams.push(stream);
        return stream;
      }
    }
  }
});

await import('../app.js');
await wait(50);

const record = el('#btn-record-toggle');
const [navSing, navSongs, navHistory] = navButtons;
const takes = () => stores.sessions.size;

// Take-Länge ohne echtes Warten: Uhr vorstellen, dazu auf Wunsch gesungene Frames einspeisen
const realNow = performance.now.bind(performance);
let clockOffset = 0;
performance.now = () => realNow() + clockOffset;
const sing = (ms = 4000, voiced = true) => {
  for (let i = 0; i < 10; i += 1) {
    worklet.port.onmessage({
      data: { type: 'pitch', voiced, midi: voiced ? 60 : null, rawMidi: voiced ? 60 : null, rms: 0.1, timestamp: i * 20 }
    });
  }
  clockOffset += ms;
};

test('C13/C14: Doppeltipp öffnet ein Mikrofon, Take steht sofort im Verlauf', async () => {
  record.click();
  record.click();
  await wait(60);
  assert.equal(streams.length, 1);
  assert.equal(liveStreams(), 1);

  sing();
  record.click();
  record.click();
  await wait(60);
  assert.equal(liveStreams(), 0);
  assert.equal(takes(), 1);
  assert.equal(el('#history-count').textContent, '1 Aufnahme');
  assert.match(el('#history-list').innerHTML, /data-session-id="1"/);
});

test('C15: Tab-Wechsel wertet den Take aus und gibt das Mikrofon frei', async () => {
  record.click();
  await wait(60);
  assert.equal(liveStreams(), 1);
  sing();
  navSongs.click();
  await wait(60);
  assert.equal(liveStreams(), 0);
  assert.equal(takes(), 2);
  navSing.click();
});

test('C15: Kalibrierung öffnen beendet zuerst die Aufnahme', async () => {
  record.click();
  await wait(60);
  sing();
  el('#btn-start-calibration').click();
  await wait(60);
  assert.equal(liveStreams(), 0);
  assert.equal(takes(), 3);
  assert.equal(el('#calibration-modal').hidden, false);
  el('#btn-cal-skip').click();
});

test('C14/C15: Tab-Wechsel während des Mikrofon-Starts lässt kein Mikrofon offen', async () => {
  record.click();
  navHistory.click();
  await wait(60);
  assert.equal(liveStreams(), 0);
  assert.equal(takes(), 3);
  navSing.click();
});

test('C14: Doppeltipp und Abbruch beim Kalibrierungs-Start', async () => {
  const before = streams.length;
  el('#btn-start-calibration').click();
  await wait();
  el('#btn-cal-action').click();
  el('#btn-cal-action').click();
  await wait(60);
  assert.equal(streams.length, before + 1);
  assert.equal(liveStreams(), 1);
  el('#btn-cal-skip').click();
  assert.equal(liveStreams(), 0);

  el('#btn-start-calibration').click();
  await wait();
  el('#btn-cal-action').click();
  el('#btn-cal-skip').click();
  await wait(60);
  assert.equal(liveStreams(), 0);
});

test('Mikrofon verweigert: deutsche Anleitung bei Aufnahme und Kalibrierung', async () => {
  micDenied = true;
  const toast = el('#toast-text');
  toast.textContent = '';
  record.click();
  await wait(60);
  assert.match(toast.textContent, /Mikrofon ist nicht erlaubt.*Website-Einstellungen/);

  toast.textContent = '';
  el('#btn-start-calibration').click();
  await wait();
  el('#btn-cal-action').click();
  await wait(60);
  assert.match(toast.textContent, /Mikrofon ist nicht erlaubt.*Website-Einstellungen/);
  el('#btn-cal-skip').click();
  micDenied = false;
});

test('Zu kurze Takes und Takes ohne Stimme werden nicht gespeichert, aber angezeigt', async () => {
  const before = takes();
  const cases = [
    [2900, true, 'Nicht gespeichert (zu kurz)'],
    [4000, false, 'Nicht gespeichert (kein Gesang erkannt)']
  ];
  for (const [ms, voiced, note] of cases) {
    el('#take-modal').hidden = true;
    record.click();
    await wait(60);
    // Die echte Zeit bis zum Stopp zählt mit, deshalb Abstand zur 3-s-Grenze
    sing(ms - 200, voiced);
    record.click();
    await wait(60);
    assert.equal(takes(), before);
    assert.equal(el('#take-modal').hidden, false);
    assert.equal(el('#take-not-saved').hidden, false);
    assert.equal(el('#take-not-saved').textContent, note);
    assert.equal(el('#btn-take-delete').hidden, true);
  }
});

test('Take löschen: späte KI-Antwort wird ignoriert, Rückgängig stellt ihn identisch her', async () => {
  record.click();
  await wait(60);
  sing();
  record.click();
  await wait(60);
  assert.equal(el('#take-not-saved').hidden, true);
  const [saved] = await getAllSessions();
  const copy = structuredClone(saved);

  let answer;
  globalThis.fetch = () => new Promise((resolve) => { answer = resolve; });
  localStorage.setItem('vc_gemini_api_key', 'test');
  el('#btn-ask-ai').click();
  await wait(60);
  assert.ok(answer, 'KI-Anfrage läuft');

  el('#btn-take-delete').click();
  await wait(60);
  assert.equal(stores.sessions.has(copy.id), false);
  assert.equal(el('#take-modal').hidden, true);
  assert.equal(el('#toast-text').textContent, 'Aufnahme gelöscht');
  assert.equal(el('#btn-toast-undo').hidden, false);

  const feedback = { score: 80, summary: 's', strengths: ['a'], improvements: ['b'], nextExercise: 'c' };
  answer({ ok: true, json: async () => ({ candidates: [{ content: { parts: [{ text: JSON.stringify(feedback) }] } }] }) });
  await wait(60);
  assert.equal(stores.sessions.has(copy.id), false);
  assert.equal(el('#take-ai-result').hidden, true);

  el('#btn-toast-undo').click();
  await wait(60);
  assert.deepEqual(stores.sessions.get(copy.id), copy);
  localStorage.removeItem('vc_gemini_api_key');
});

test('Mehrfach-Löschen entfernt nur die Auswahl, Rückgängig stellt alles identisch her', async () => {
  const made = [];
  for (const title of ['A', 'B', 'C']) made.push(await saveTakeSession({ songTitle: title, stabilityPct: null }));
  await updateTakeSessionAiFeedback(made[0].id, { score: 71, summary: 'gut', strengths: ['x'], improvements: [], nextExercise: '' });
  const before = structuredClone(await getAllSessions());

  const deleted = await deleteSessions([made[0].id, made[2].id]);
  const left = (await getAllSessions()).map((s) => s.id);
  assert.deepEqual(left, before.map((s) => s.id).filter((id) => id !== made[0].id && id !== made[2].id));

  await restoreSessions(deleted);
  const byId = (list) => [...list].sort((a, b) => a.id - b.id);
  assert.deepEqual(byId(await getAllSessions()), byId(before));
});
