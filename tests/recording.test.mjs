import test from 'node:test';
import assert from 'node:assert/strict';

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
const navButtons = ['sing', 'songs', 'profile'].map((tab) => {
  const btn = new FakeElement();
  btn.dataset.tab = tab;
  return btn;
});

// IndexedDB: nur was db.js benutzt
const stores = { songs: new Map(), audioBlobs: new Map(), profile: new Map(), sessions: new Map() };
let nextSessionId = 1;
const request = (result) => {
  const req = { result };
  setTimeout(() => req.onsuccess?.({ target: req }));
  return req;
};
const fakeDb = {
  transaction() {
    const tx = {
      objectStore: (name) => ({
        getAll: () => request([...stores[name].values()]),
        get: (id) => request(stores[name].get(id)),
        put: (rec) => request(stores[name].set(rec.id, rec)),
        delete: (id) => request(stores[name].delete(id)),
        add: (rec) => {
          const id = nextSessionId;
          nextSessionId += 1;
          stores[name].set(id, { ...rec, id });
          return request(id);
        }
      })
    };
    // Abschluss erst melden, wenn jemand darauf wartet
    Object.defineProperty(tx, 'oncomplete', { set: (fn) => setTimeout(fn) });
    return tx;
  }
};

const streams = [];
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
globalThis.AudioWorkletNode = class { constructor() { return node(); } };
globalThis.MediaRecorder = class {
  static isTypeSupported() { return true; }
  start() { this.state = 'recording'; this.ondataavailable({ data: new Blob(['x']) }); }
  stop() { this.state = 'inactive'; setTimeout(() => this.onstop()); }
};
globalThis.indexedDB = { open: () => request(fakeDb) };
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
const [navSing, navSongs, navProfile] = navButtons;
const takes = () => stores.sessions.size;

test('C13/C14: Doppeltipp öffnet ein Mikrofon, Take steht sofort im Verlauf', async () => {
  record.click();
  record.click();
  await wait(60);
  assert.equal(streams.length, 1);
  assert.equal(liveStreams(), 1);

  record.click();
  record.click();
  await wait(60);
  assert.equal(liveStreams(), 0);
  assert.equal(takes(), 1);
  assert.equal(el('#history-count').textContent, '1');
  assert.match(el('#history-list').innerHTML, /data-session-id="1"/);
});

test('C15: Tab-Wechsel wertet den Take aus und gibt das Mikrofon frei', async () => {
  record.click();
  await wait(60);
  assert.equal(liveStreams(), 1);
  navSongs.click();
  await wait(60);
  assert.equal(liveStreams(), 0);
  assert.equal(takes(), 2);
  navSing.click();
});

test('C15: Kalibrierung öffnen beendet zuerst die Aufnahme', async () => {
  record.click();
  await wait(60);
  el('#btn-start-calibration').click();
  await wait(60);
  assert.equal(liveStreams(), 0);
  assert.equal(takes(), 3);
  assert.equal(el('#calibration-modal').hidden, false);
  el('#btn-cal-skip').click();
});

test('C14/C15: Tab-Wechsel während des Mikrofon-Starts lässt kein Mikrofon offen', async () => {
  record.click();
  navProfile.click();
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
