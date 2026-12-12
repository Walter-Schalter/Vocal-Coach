/* UltraStar .txt Parser, Tonhöhen-Umrechnung & Demo-Song-Bibliothek */

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

export function midiToHz(midi) {
  return 440 * Math.pow(2, (midi - 69) / 12);
}

export function hzToMidi(hz) {
  if (!Number.isFinite(hz) || hz <= 0) return 0;
  return 69 + 12 * Math.log2(hz / 440);
}

export function midiToNoteName(midi) {
  if (!Number.isFinite(midi)) return '–';
  const rounded = Math.round(midi);
  const name = NOTE_NAMES[((rounded % 12) + 12) % 12];
  const octave = Math.floor(rounded / 12) - 1;
  return `${name}${octave}`;
}

export function centsBetween(hz, targetHz) {
  if (!Number.isFinite(hz) || !Number.isFinite(targetHz) || hz <= 0 || targetHz <= 0) {
    return 0;
  }
  return 1200 * Math.log2(hz / targetHz);
}

export function computeShiftedTargetMidi(targetMidi, octaveShiftSemitones = 0) {
  return targetMidi + (octaveShiftSemitones || 0);
}

export function computeCentsDiff(sungMidi, targetMidi, octaveShiftSemitones = 0) {
  if (!Number.isFinite(sungMidi) || !Number.isFinite(targetMidi) || sungMidi <= 0) {
    return 0;
  }
  const targetMidiShifted = computeShiftedTargetMidi(targetMidi, octaveShiftSemitones);
  return (sungMidi - targetMidiShifted) * 100;
}

export function pickOptimalOctaveShift(sungMidis, targetMidis, candidates = [-12, 0, 12]) {
  if (!sungMidis || !targetMidis || !sungMidis.length || sungMidis.length !== targetMidis.length) {
    return { shift: 0, residualCents: 0 };
  }
  const diffs = [];
  for (let i = 0; i < sungMidis.length; i += 1) {
    if (Number.isFinite(sungMidis[i]) && sungMidis[i] > 0 && Number.isFinite(targetMidis[i])) {
      diffs.push(sungMidis[i] - targetMidis[i]);
    }
  }
  if (!diffs.length) {
    return { shift: 0, residualCents: 0 };
  }
  const medDiff = computeMedian(diffs);
  let bestShift = 0;
  let bestAbsCents = Infinity;
  let bestResidualCents = 0;
  for (const shift of candidates) {
    const residualCents = (medDiff - shift) * 100;
    const absCents = Math.abs(residualCents);
    if (absCents < bestAbsCents - 0.01 || (Math.abs(absCents - bestAbsCents) <= 0.01 && shift === 0)) {
      bestAbsCents = absCents;
      bestShift = shift;
      bestResidualCents = residualCents;
    }
  }
  return { shift: bestShift, residualCents: bestResidualCents };
}

function parseLocaleFloat(value, fallback = 0) {
  if (value === undefined || value === null) return fallback;
  const normalized = String(value).trim().replace(',', '.');
  const num = Number.parseFloat(normalized);
  return Number.isFinite(num) ? num : fallback;
}

function computeMedian(values) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[mid - 1] + sorted[mid]) / 2
    : sorted[mid];
}

export function parseUltraStar(rawText) {
  if (typeof rawText !== 'string' || !rawText.trim()) {
    throw new Error('Ungültige UltraStar-Datei: Der Text ist leer.');
  }

  const cleanText = rawText.replace(/^\uFEFF/, '');
  const rawLines = cleanText.split(/\r?\n/);

  const meta = {
    title: 'Unbekannter Song',
    artist: 'Unbekannter Interpret',
    bpm: 0,
    gapMs: 0,
    startSec: 0,
    language: '',
    genre: '',
    year: '',
    relative: false
  };

  const rawNotes = [];
  const lineBreakBeats = [];
  let beatOffset = 0;
  let currentPlayer = 1;
  let sawEnd = false;

  const noteRegex = /^([:*FRG])\s+(-?\d+)\s+(\d+)\s+(-?\d+)(?: (.*))?$/;
  const breakRegex = /^-\s*(-?\d+)(?:\s+(-?\d+))?$/;

  for (const line of rawLines) {
    if (sawEnd) break;
    const rawLine = line.replace(/\r$/, '');
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    if (trimmed.startsWith('#')) {
      const colonIdx = trimmed.indexOf(':');
      if (colonIdx === -1) continue;
      const key = trimmed.slice(1, colonIdx).trim().toUpperCase();
      const val = trimmed.slice(colonIdx + 1).trim();

      switch (key) {
        case 'TITLE':
          if (val) meta.title = val;
          break;
        case 'ARTIST':
          if (val) meta.artist = val;
          break;
        case 'BPM':
          meta.bpm = parseLocaleFloat(val, 0);
          break;
        case 'GAP':
          meta.gapMs = parseLocaleFloat(val, 0);
          break;
        case 'START':
          meta.startSec = parseLocaleFloat(val, 0);
          break;
        case 'LANGUAGE':
          meta.language = val;
          break;
        case 'GENRE':
          meta.genre = val;
          break;
        case 'YEAR':
          meta.year = val;
          break;
        case 'RELATIVE':
          meta.relative = val.toUpperCase() === 'YES' || val === '1' || val.toUpperCase() === 'TRUE';
          break;
        default:
          break;
      }
      continue;
    }

    // Duett-Umschaltung: wir folgen Spur 1 (P1), damit sich Stimmen nicht überlagern
    const playerMatch = /^P\s*([12])$/i.exec(trimmed);
    if (playerMatch) {
      currentPlayer = Number.parseInt(playerMatch[1], 10);
      continue;
    }

    if (trimmed === 'E' || trimmed === 'e') {
      sawEnd = true;
      break;
    }

    if (currentPlayer !== 1) continue;

    // Wichtig: Zeilenenden ohne right-trim prüfen, damit Wort-Leerzeichen am Silbenende erhalten bleiben
    const noteMatch = noteRegex.exec(rawLine);
    if (noteMatch) {
      const symbol = noteMatch[1];
      const beat = Number.parseInt(noteMatch[2], 10) + (meta.relative ? beatOffset : 0);
      const lengthBeats = Math.max(1, Number.parseInt(noteMatch[3], 10));
      const rawPitch = Number.parseInt(noteMatch[4], 10);
      const syllableText = noteMatch[5] !== undefined ? noteMatch[5] : '';

      let type = 'normal';
      if (symbol === '*') type = 'golden';
      else if (symbol === 'F' || symbol === 'R' || symbol === 'G') type = 'freestyle';

      rawNotes.push({
        symbol,
        type,
        startBeat: beat,
        lengthBeats,
        endBeat: beat + lengthBeats,
        rawPitch,
        rawText: syllableText,
        lineBreakIndex: lineBreakBeats.length
      });
      continue;
    }

    const breakMatch = breakRegex.exec(trimmed);
    if (breakMatch) {
      const b1 = Number.parseInt(breakMatch[1], 10);
      const b2 = breakMatch[2] !== undefined ? Number.parseInt(breakMatch[2], 10) : null;
      if (meta.relative) {
        const absBreak = beatOffset + b1;
        lineBreakBeats.push(absBreak);
        beatOffset += b2 !== null ? b2 : b1;
      } else {
        lineBreakBeats.push(b1);
      }
    }
  }

  if (!Number.isFinite(meta.bpm) || meta.bpm <= 0) {
    throw new Error('Ungültige UltraStar-Datei: #BPM fehlt oder ist nicht positiv.');
  }

  if (!rawNotes.length) {
    throw new Error('Ungültige UltraStar-Datei: Keine gesungenen Noten gefunden.');
  }

  // Prüfen, ob Roh-Tonhöhen bereits im MIDI-Bereich (36–96) liegen oder UltraStar-relativ um C4 (60) sind
  const scoredRawPitches = rawNotes
    .filter((n) => n.type !== 'freestyle')
    .map((n) => n.rawPitch);
  const pitchSample = scoredRawPitches.length ? scoredRawPitches : rawNotes.map((n) => n.rawPitch);
  const rawMedian = computeMedian(pitchSample);
  const alreadyMidi = rawMedian >= 36 && rawMedian <= 96;

  const beatToSec = (beat) => meta.gapMs / 1000 + (beat * 15) / meta.bpm;

  // Noten zeitlich stabil sortieren (falls Eingabe leicht unsortiert war)
  const indexed = rawNotes.map((n, idx) => ({ ...n, _origIdx: idx }));
  indexed.sort((a, b) => a.startBeat - b.startBeat || a._origIdx - b._origIdx);

  const notes = indexed.map((n, index) => {
    const midi = alreadyMidi ? n.rawPitch : 60 + n.rawPitch;
    const clampedMidi = Math.max(24, Math.min(108, midi));
    const startSec = Math.max(0, beatToSec(n.startBeat));
    const endSec = Math.max(startSec + 0.04, beatToSec(n.endBeat));
    const durationSec = endSec - startSec;
    return {
      index,
      type: n.type,
      startBeat: n.startBeat,
      lengthBeats: n.lengthBeats,
      startSec,
      endSec,
      durationSec,
      rawPitch: n.rawPitch,
      midi: clampedMidi,
      hz: midiToHz(clampedMidi),
      noteName: midiToNoteName(clampedMidi),
      rawText: n.rawText,
      text: n.rawText,
      lineBreakIndex: n.lineBreakIndex,
      lineIndex: 0,
      isPhraseEnd: false
    };
  });

  // Zeilen anhand der lineBreakIndex-Gruppierung zusammenbauen
  const lines = [];
  const lineGroups = new Map();
  for (const note of notes) {
    if (!lineGroups.has(note.lineBreakIndex)) {
      lineGroups.set(note.lineBreakIndex, []);
    }
    lineGroups.get(note.lineBreakIndex).push(note);
  }

  const sortedGroupKeys = [...lineGroups.keys()].sort((a, b) => a - b);
  sortedGroupKeys.forEach((groupKey, lineIdx) => {
    const groupNotes = lineGroups.get(groupKey);
    const noteIndices = [];
    let minMidi = Infinity;
    let maxMidi = -Infinity;
    let combinedText = '';

    for (const note of groupNotes) {
      note.lineIndex = lineIdx;
      noteIndices.push(note.index);
      if (note.type !== 'freestyle') {
        if (note.midi < minMidi) minMidi = note.midi;
        if (note.midi > maxMidi) maxMidi = note.midi;
      }
      combinedText += note.rawText;
    }

    if (minMidi === Infinity) {
      minMidi = groupNotes[0].midi;
      maxMidi = groupNotes[0].midi;
    }

    const displayLineText = combinedText.replace(/\s+/g, ' ').trim() || '♪';
    lines.push({
      lineIndex: lineIdx,
      startSec: groupNotes[0].startSec,
      endSec: groupNotes[groupNotes.length - 1].endSec,
      text: displayLineText,
      noteIndices,
      minMidi,
      maxMidi
    });
  });

  // Phrasen-Enden markieren (letzte gewertete Note einer Zeile oder vor Pause > 0.45 s)
  for (let i = 0; i < lines.length; i += 1) {
    const indices = lines[i].noteIndices;
    for (let j = indices.length - 1; j >= 0; j -= 1) {
      const candidate = notes[indices[j]];
      if (candidate.type !== 'freestyle') {
        candidate.isPhraseEnd = true;
        break;
      }
    }
  }
  for (let i = 0; i < notes.length - 1; i += 1) {
    const curr = notes[i];
    const next = notes[i + 1];
    if (curr.type !== 'freestyle' && next.startSec - curr.endSec > 0.45) {
      curr.isPhraseEnd = true;
    }
  }

  const scoredNotes = notes.filter((n) => n.type !== 'freestyle');
  const rangeSource = scoredNotes.length ? scoredNotes : notes;
  const midiValues = rangeSource.map((n) => n.midi);
  const minMidi = Math.min(...midiValues);
  const maxMidi = Math.max(...midiValues);
  const medianMidi = computeMedian(midiValues);
  const durationSec = notes[notes.length - 1].endSec;

  return {
    mode: 'notes',
    meta,
    notes,
    lines,
    durationSec,
    minMidi,
    maxMidi,
    medianMidi,
    scoredNoteCount: scoredNotes.length,
    pitchMode: alreadyMidi ? 'midi' : 'ultrastar-c4'
  };
}

export function computeRecommendedOctaveShift(parsedSong, voiceProfile) {
  if (!parsedSong || !parsedSong.notes || !parsedSong.notes.length) {
    return { shift: 0, reason: 'Keine Song-Noten vorhanden – Originaltonlage gewählt.' };
  }
  const profile = voiceProfile || { lowMidi: 45, passaggioMidi: 58, highMidi: 67 };
  const lowMidi = Number.isFinite(profile.lowMidi) ? profile.lowMidi : 45;
  const passaggioMidi = Number.isFinite(profile.passaggioMidi) ? profile.passaggioMidi : 58;
  const highMidi = Number.isFinite(profile.highMidi) ? profile.highMidi : 67;

  const scored = parsedSong.notes.filter((n) => n.type !== 'freestyle');
  const sampleNotes = scored.length ? scored : parsedSong.notes;
  const sweetSpot = (lowMidi + 3 + passaggioMidi + 2) / 2;

  const candidates = [0, -12, 12];
  let best = { shift: 0, cost: Infinity, lowOut: 0, highOut: 0 };

  for (const shift of candidates) {
    let cost = 0;
    let lowOut = 0;
    let highOut = 0;

    for (const note of sampleNotes) {
      const shifted = note.midi + shift;
      if (shifted < lowMidi) {
        const diff = lowMidi - shifted;
        cost += diff * 3.0;
        lowOut += 1;
      } else if (shifted > highMidi) {
        const diff = shifted - highMidi;
        cost += diff * 2.5;
        highOut += 1;
      }
    }

    const avgCost = cost / sampleNotes.length;
    const medianDist = Math.abs(parsedSong.medianMidi + shift - sweetSpot) * 0.15;
    // Leichter Bonus für Original (0), wenn zwei Lagen gleich gut passen
    const originTieBreak = shift === 0 ? -0.05 : 0;
    const totalCost = avgCost + medianDist + originTieBreak;

    if (totalCost < best.cost) {
      best = { shift, cost: totalCost, lowOut, highOut };
    }
  }

  let reason = 'Originaltonlage passt bereits bequem zu deinem Stimmumfang.';
  if (best.shift === -12) {
    reason = 'Automatisch 1 Oktave tiefer (-12 HT), damit hohe Stellen entspannt in deiner Lage bleiben.';
  } else if (best.shift === 12) {
    reason = 'Automatisch 1 Oktave höher (+12 HT), damit tiefe Töne nicht wegsacken.';
  }

  return { shift: best.shift, reason };
}

export function getBuiltInDemoSongs() {
  return [
    {
      id: 'demo-bariton-abendlicht',
      isDemo: true,
      rawText: `#TITLE:Abendlicht am Hafen
#ARTIST:Studio Bariton
#LANGUAGE:Deutsch
#GENRE:Bariton-Ballade
#BPM:168
#GAP:500
: 0 4 -15 A
: 4 4 -13 bend
: 8 6 -12 licht 
: 14 4 -10 am 
* 18 8 -13 Ha
: 26 6 -15 fen
- 34
: 36 4 -17 stil
: 40 4 -15 les 
: 44 6 -13 Was
: 50 4 -12 ser 
: 54 6 -10 trägt 
* 60 8 -13 uns
- 70
: 72 4 -12 wei
: 76 4 -10 ter 
: 80 6 -8 durch 
: 86 4 -10 die 
* 90 8 -5 Nacht
- 100
: 102 4 -7 je
: 106 4 -8 der 
: 110 6 -10 Ton 
: 116 4 -12 bleibt 
: 120 6 -13 warm 
* 126 8 -15 hier
- 136
: 138 4 -10 schau 
: 142 4 -8 hin
: 146 6 -5 auf 
: 152 4 -3 zum 
* 156 8 -1 Licht
: 164 6 -5 fern
- 172
: 174 4 -8 ruht 
: 178 4 -10 der 
: 182 6 -12 Wind 
: 188 4 -13 im 
* 192 10 -15 Land
E`
    },
    {
      id: 'demo-pop-horizont',
      isDemo: true,
      rawText: `#TITLE:Goldener Horizont
#ARTIST:Klangwerk
#LANGUAGE:Deutsch
#GENRE:Pop-Ballade
#BPM:192
#GAP:400
: 0 4 4 Gol
: 4 4 7 de
: 8 6 9 ner 
: 14 4 11 Ho
* 18 8 12 ri
: 26 6 9 zont
- 34
: 36 4 7 ü
: 40 4 9 ber 
: 44 6 11 den 
: 50 4 12 Dä
* 54 8 14 chern 
: 62 6 12 wach
- 70
: 72 4 16 hoch 
: 76 4 14 hin
: 80 6 12 aus 
: 86 4 11 in 
* 90 8 17 klares 
: 98 6 14 Blau
- 106
: 108 4 12 hal
: 112 4 11 te 
: 116 6 9 fest 
: 122 4 7 was 
: 126 6 5 in 
* 132 8 4 dir 
: 140 6 7 klingt
- 148
: 150 4 9 lei
: 154 4 11 chter 
: 158 6 14 Schritt 
: 164 4 12 frei 
* 168 8 16 im 
: 176 6 12 Ton
- 184
: 186 4 9 bis 
: 190 4 7 der 
: 194 6 5 Mor
: 200 4 4 gen 
* 204 10 0 strahlt
E`
    },
    {
      id: 'demo-warmup-wolken',
      isDemo: true,
      rawText: `#TITLE:Aufwärts durch die Wolken
#ARTIST:Stimm-Warmup
#LANGUAGE:Deutsch
#GENRE:Melodie-Training
#BPM:216
#GAP:300
: 0 4 0 Auf
: 4 4 2 wärts 
: 8 6 4 durch 
: 14 4 5 die 
: 18 6 7 Wol
* 24 8 9 ken
- 34
: 36 4 7 Schritt 
: 40 4 5 für 
: 44 6 4 Schritt 
: 50 4 2 wird 
: 54 6 0 es 
* 60 8 4 leicht
- 70
F 72 6 0 Locker 
F 78 6 2 atmen 
F 84 6 4 vor 
F 90 6 5 dem 
F 96 8 7 Refrain
- 106
: 108 4 12 flieg 
: 112 4 11 hoch 
: 116 6 9 und 
: 122 4 7 trag 
: 126 6 9 den 
* 132 8 12 Klang
- 142
: 144 4 11 wei
: 148 4 9 cher 
: 152 6 7 Über
: 158 4 5 gang 
: 162 6 4 trägt 
* 168 8 7 weit
- 178
: 180 4 5 kla
: 184 4 4 rer 
: 188 6 2 Bo
: 194 4 0 gen 
* 198 10 0 heim
E`
    }
  ];
}
