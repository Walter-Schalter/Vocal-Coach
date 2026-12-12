/* LRC-Parser & direkte In-App-Songsuche über LRCLIB (ohne Login) */

const LRCLIB_SEARCH_URL = 'https://lrclib.net/api/search';
const LRCLIB_CLIENT_HEADER = 'StimmCoach-PWA/1.0 (https://walter-schalter.github.io/Vocal-Coach/)';

export function parseLrcLyrics(syncedLyrics, plainLyrics, meta = {}) {
  const title = (meta.title || 'Unbekannter Song').trim();
  const artist = (meta.artist || 'Unbekannter Interpret').trim();
  const album = (meta.album || '').trim();
  const lrclibId = meta.lrclibId || null;
  const rawDuration = Number(meta.durationSec) || 0;

  let offsetMs = 0;
  const parsedEntries = [];
  const tagLineRegex = /^\[(ti|ar|al|by|length|re|ve|au|lr):([^\]]*)\]$/i;
  const offsetRegex = /^\[offset:\s*([+-]?\d+)\s*\]$/i;
  const timeTagRegex = /\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/g;

  if (typeof syncedLyrics === 'string' && syncedLyrics.trim()) {
    const rawLines = syncedLyrics.replace(/^\uFEFF/, '').split(/\r?\n/);

    for (const rawLine of rawLines) {
      const trimmed = rawLine.trim();
      if (!trimmed) continue;

      const offsetMatch = offsetRegex.exec(trimmed);
      if (offsetMatch) {
        offsetMs = Number.parseInt(offsetMatch[1], 10) || 0;
        continue;
      }

      if (tagLineRegex.test(trimmed)) continue;

      const timestamps = [];
      let match;
      timeTagRegex.lastIndex = 0;
      while ((match = timeTagRegex.exec(trimmed)) !== null) {
        const mins = Number.parseInt(match[1], 10);
        const secs = Number.parseInt(match[2], 10);
        const fracRaw = match[3] || '0';
        const fracSec =
          fracRaw.length === 3
            ? Number.parseInt(fracRaw, 10) / 1000
            : fracRaw.length === 2
              ? Number.parseInt(fracRaw, 10) / 100
              : Number.parseInt(fracRaw, 10) / 10;
        const startSec = Math.max(0, mins * 60 + secs + fracSec - offsetMs / 1000);
        timestamps.push(startSec);
      }

      if (!timestamps.length) continue;

      const lyricText = trimmed.replace(timeTagRegex, '').replace(/\s+/g, ' ').trim();
      if (!lyricText) continue;

      for (const ts of timestamps) {
        parsedEntries.push({ startSec: ts, text: lyricText });
      }
    }
  }

  let hasSyncedTimestamps = parsedEntries.length > 0;
  let lines = [];

  if (hasSyncedTimestamps) {
    parsedEntries.sort((a, b) => a.startSec - b.startSec);
    lines = parsedEntries.map((entry, idx) => {
      const next = parsedEntries[idx + 1];
      const fallbackEnd =
        rawDuration > entry.startSec + 1 ? Math.min(rawDuration, entry.startSec + 8.0) : entry.startSec + 4.5;
      const endSec = next
        ? Math.max(entry.startSec + 0.4, Math.min(next.startSec, entry.startSec + 8.0))
        : fallbackEnd;
      return {
        lineIndex: idx,
        startSec: entry.startSec,
        endSec,
        text: entry.text,
        noteIndices: []
      };
    });
  } else if (typeof plainLyrics === 'string' && plainLyrics.trim()) {
    const plainLines = plainLyrics
      .replace(/^\uFEFF/, '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);

    if (plainLines.length) {
      const totalSpan = rawDuration > 10 ? rawDuration : plainLines.length * 4;
      const stepSec = Math.max(2.0, totalSpan / plainLines.length);
      lines = plainLines.map((text, idx) => ({
        lineIndex: idx,
        startSec: idx * stepSec,
        endSec: (idx + 1) * stepSec,
        text,
        noteIndices: []
      }));
    }
  }

  if (!lines.length) {
    throw new Error('Für diesen Song liegen keine verwertbaren Songtexte vor.');
  }

  const lastEnd = lines[lines.length - 1].endSec;
  const durationSec = Math.max(rawDuration, lastEnd);

  return {
    mode: 'lyrics',
    hasSyncedTimestamps,
    meta: {
      title,
      artist,
      album,
      durationSec,
      source: 'lrclib',
      lrclibId
    },
    notes: [],
    lines,
    durationSec,
    minMidi: 48,
    maxMidi: 72,
    medianMidi: 60,
    scoredNoteCount: 0
  };
}

export async function searchLrclib(query, { signal } = {}) {
  const cleaned = (query || '').trim();
  if (!cleaned) return [];

  const url = `${LRCLIB_SEARCH_URL}?q=${encodeURIComponent(cleaned)}`;
  const response = await fetch(url, {
    method: 'GET',
    headers: {
      'Lrclib-Client': LRCLIB_CLIENT_HEADER
    },
    signal
  });

  if (!response.ok) {
    throw new Error(`LRCLIB-Suche fehlgeschlagen (HTTP ${response.status}).`);
  }

  const data = await response.json();
  if (!Array.isArray(data)) return [];

  const seen = new Set();
  const normalized = [];

  for (const item of data) {
    if (!item || typeof item !== 'object') continue;
    const synced = typeof item.syncedLyrics === 'string' && item.syncedLyrics.trim() ? item.syncedLyrics : '';
    const plain = typeof item.plainLyrics === 'string' && item.plainLyrics.trim() ? item.plainLyrics : '';
    if (!synced && !plain) continue;

    const title = (item.trackName || item.name || 'Unbekannter Song').trim();
    const artist = (item.artistName || 'Unbekannter Interpret').trim();
    const album = (item.albumName || '').trim();
    const durationSec = Number(item.duration) || 0;
    const hasSynced = Boolean(synced);

    const dedupeKey = `${title.toLowerCase()}|${artist.toLowerCase()}|${Math.round(durationSec)}|${hasSynced ? 1 : 0}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    normalized.push({
      lrclibId: item.id,
      title,
      artist,
      album,
      durationSec,
      hasSynced,
      syncedLyrics: synced,
      plainLyrics: plain
    });
  }

  // Synchronisierte Treffer zuerst anzeigen
  normalized.sort((a, b) => Number(b.hasSynced) - Number(a.hasSynced));
  return normalized.slice(0, 20);
}
