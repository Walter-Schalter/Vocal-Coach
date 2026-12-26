import test from 'node:test';
import assert from 'node:assert/strict';

let reads = 0;
const store = new Map();
globalThis.localStorage = {
  getItem: (k) => { reads += 1; return store.get(k) ?? null; },
  setItem: (k, v) => store.set(k, v),
  removeItem: (k) => store.delete(k)
};
const sp = await import('../spotify-sync.js');

const connect = () =>
  sp.saveSpotifyTokens({ accessToken: 'test', refreshToken: 'test', expiresAt: Date.now() + 3.6e6 });

test('B11: kleine Abweichung läuft über ~1 s ein, echter Sprung sofort', async () => {
  connect();
  let now = 0;
  let progress = 10000;
  const poller = new sp.SpotifySmartPoller({
    nowPerf: () => now,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ is_playing: true, progress_ms: progress, item: { id: 'a', name: 'A', duration_ms: 1 } })
    })
  });
  await poller.pollOnce();

  for (const drift of [500, -500]) {
    now += 4500;
    const before = poller.getInterpolatedState(now, 0).rawMs;
    progress = before + drift;
    await poller.pollOnce();
    assert.equal(poller.getInterpolatedState(now, 0).rawMs, before);
    let last = before;
    for (let ms = 16; ms <= 1000; ms += 16) {
      const raw = poller.getInterpolatedState(now + ms, 0).rawMs;
      assert.ok(raw > last && raw - last < 25);
      last = raw;
    }
    assert.equal(poller.getInterpolatedState(now + 2000, 0).rawMs, progress + 2000);
  }

  now += 4500;
  progress = 90000;
  await poller.pollOnce();
  assert.equal(poller.getInterpolatedState(now, 0).rawMs, 90000);
});

test('B12: Verbindung und Offset kommen aus dem Speicher und bleiben aktuell', () => {
  connect();
  sp.saveSpotifyOffsetMs(250);
  assert.equal(sp.isSpotifyConnected(), true);
  assert.equal(sp.getSpotifyOffsetMs(), 250);
  reads = 0;
  for (let i = 0; i < 100; i += 1) {
    sp.isSpotifyConnected();
    sp.getSpotifyOffsetMs();
  }
  assert.equal(reads, 0);
  sp.disconnectSpotify();
  assert.equal(sp.isSpotifyConnected(), false);
  sp.saveSpotifyOffsetMs(-100);
  assert.equal(sp.getSpotifyOffsetMs(), -100);
});
