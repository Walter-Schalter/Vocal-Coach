/* Passiver Start, Sliding-Window-Matcher & automatische Zurückspul-Erkennung */

import { hzToMidi } from './ultrastar-parser.js';

function clamp(v, min, max) {
  return v < min ? min : v > max ? max : v;
}

function median(arr) {
  if (!arr.length) return 0;
  const copy = [...arr].sort((a, b) => a - b);
  const mid = Math.floor(copy.length / 2);
  return copy.length % 2 === 0 ? (copy[mid - 1] + copy[mid]) / 2 : copy[mid];
}

export class SyncEngine {
  constructor(parsedSong, options = {}) {
    this.song = parsedSong;
    this.mode = parsedSong?.mode === 'lyrics' ? 'lyrics' : 'notes';
    this.octaveShift = options.octaveShift || 0;
    this.onSyncEvent = typeof options.onSyncEvent === 'function' ? options.onSyncEvent : null;

    this.scoredNotes = (parsedSong?.notes || []).filter((n) => n.type !== 'freestyle');
    if (!this.scoredNotes.length) {
      this.scoredNotes = parsedSong?.notes || [];
    }

    this.reset();
  }

  reset() {
    this.status = 'idle'; // 'idle' | 'waiting' | 'paused' | 'tracking' | 'finished'
    this.pausedFromStatus = 'waiting';
    this.anchorLineIndex = 0;
    this.songTime = 0;
    this.tempoScale = 1.0;
    this.confidence = 0;

    this.sungEvents = [];
    this.activeNote = null;
    this.silenceSec = 0;
    this.lyricsVoiceOnsetSec = 0;
    this.lastEventTime = -Infinity;
    this.lastJumpFrameTime = -Infinity;

    this.mismatchStreak = 0;
    this.pendingRemoteTime = null;
    this.lastEvaluatedEventId = 0;
    this.eventSeq = 0;
  }

  setOctaveShift(shift) {
    this.octaveShift = shift || 0;
  }

  startWaiting(anchorLineIndex = 0) {
    this.anchorLineIndex = clamp(anchorLineIndex, 0, Math.max(0, this.song.lines.length - 1));
    const anchorLine = this.song.lines[this.anchorLineIndex];
    this.songTime = anchorLine ? anchorLine.startSec : 0;
    this.status = 'waiting';
    this.tempoScale = 1.0;
    this.confidence = 0;
    this.sungEvents = [];
    this.activeNote = null;
    this.silenceSec = 0;
    this.lyricsVoiceOnsetSec = 0;
    this.mismatchStreak = 0;
    this.pendingRemoteTime = null;
    this.lastEvaluatedEventId = 0;
  }

  pause() {
    if (this.status === 'waiting' || this.status === 'tracking') {
      this.pausedFromStatus = this.status;
      this.status = 'paused';
      this.activeNote = null;
    }
  }

  resume() {
    if (this.status === 'paused') {
      this.status = this.pausedFromStatus === 'tracking' ? 'tracking' : 'waiting';
      this.activeNote = null;
      this.silenceSec = 0;
      this.mismatchStreak = 0;
    }
  }

  nudgeTime(deltaSec) {
    const maxSec = Math.max(0, this.song?.durationSec || 0);
    this.songTime = clamp(this.songTime + deltaSec, 0, maxSec);
    this.emit('manual-jump', {
      lineIndex: this.getCurrentLineIndex(),
      songTime: this.songTime,
      confidence: 1
    });
  }

  jumpToLine(lineIndex) {
    if (!this.song.lines.length) return;
    const clampedIdx = clamp(lineIndex, 0, this.song.lines.length - 1);
    const line = this.song.lines[clampedIdx];
    this.anchorLineIndex = clampedIdx;
    this.songTime = line.startSec;
    this.sungEvents = [];
    this.activeNote = null;
    this.silenceSec = 0;
    this.lyricsVoiceOnsetSec = 0;
    this.mismatchStreak = 0;
    this.pendingRemoteTime = null;
    this.lastJumpFrameTime = this.lastEventTime;

    if (this.status === 'finished') {
      this.status = 'tracking';
    }
    this.emit('manual-jump', {
      lineIndex: clampedIdx,
      songTime: this.songTime,
      confidence: 1
    });
  }

  emit(type, payload = {}) {
    if (this.onSyncEvent) {
      this.onSyncEvent({ type, ...payload });
    }
  }

  processFrame(frame, dtSec = 0.02) {
    if (this.status !== 'waiting' && this.status !== 'tracking') {
      return this.getState();
    }

    const nowSec = Number.isFinite(frame.time) ? frame.time : Math.max(0, this.lastEventTime + dtSec);
    this.lastEventTime = nowSec;

    // 1. Noten-Segmentierung aus Live-Pitch & Lautstärke
    const midi =
      Number.isFinite(frame.midi) && frame.midi > 0
        ? frame.midi
        : frame.f0 > 0
          ? hzToMidi(frame.f0)
          : 0;
    const isVoiced = Boolean(frame.voiced) && midi > 0 && (frame.confidence ?? 1) >= 0.75;

    // Melodie- & Text-Modus (LRCLIB-Songs ohne Notendaten)
    if (this.mode === 'lyrics') {
      if (this.status === 'waiting') {
        if (isVoiced) {
          this.lyricsVoiceOnsetSec += dtSec;
          if (this.lyricsVoiceOnsetSec >= 0.28) {
            this.status = 'tracking';
            const anchorLine = this.song.lines[this.anchorLineIndex];
            this.songTime = Math.max(0, (anchorLine ? anchorLine.startSec : 0) + 0.1);
            this.confidence = 1;
            this.emit('locked', {
              lineIndex: this.anchorLineIndex,
              songTime: this.songTime,
              confidence: 1
            });
          }
        } else {
          this.lyricsVoiceOnsetSec = Math.max(0, this.lyricsVoiceOnsetSec - dtSec * 0.5);
        }
        return this.getState();
      }

      this.songTime += Math.max(0, dtSec) * this.tempoScale;
      if (this.songTime >= this.song.durationSec + 1.5) {
        this.status = 'finished';
        this.emit('finished', { songTime: this.songTime });
      }
      return this.getState();
    }

    let newCompletedOrStarted = false;

    if (isVoiced) {
      this.silenceSec = 0;
      const dbfs = Number.isFinite(frame.dbfs) ? frame.dbfs : -24;

      if (!this.activeNote) {
        this.activeNote = {
          onset: nowSec,
          lastTime: nowSec,
          midiSamples: [midi],
          medianMidi: midi,
          peakDb: dbfs,
          sawDip: false,
          pitchShiftStreak: 0,
          pitchShiftStartTime: nowSec,
          provisionalAdded: false
        };
      } else {
        const diffMidi = Math.abs(midi - this.activeNote.medianMidi);
        const curDur = nowSec - this.activeNote.onset;

        // Amplituden-Einbruch für wiederholte Silben auf gleicher Tonhöhe erkennen
        if (this.activeNote.peakDb - dbfs >= 6.0) {
          this.activeNote.sawDip = true;
        }
        const rearticulated =
          this.activeNote.sawDip && dbfs - this.activeNote.peakDb >= -2.5 && curDur >= 0.14;

        if (diffMidi >= 0.85) {
          if (this.activeNote.pitchShiftStreak === 0) {
            this.activeNote.pitchShiftStartTime = nowSec;
          }
          this.activeNote.pitchShiftStreak += 1;
        } else {
          this.activeNote.pitchShiftStreak = 0;
        }

        if (this.activeNote.pitchShiftStreak >= 3 || rearticulated) {
          const splitTime =
            this.activeNote.pitchShiftStreak >= 3 ? this.activeNote.pitchShiftStartTime : nowSec;
          this.finalizeActiveNote(splitTime);
          newCompletedOrStarted = true;
          this.activeNote = {
            onset: splitTime,
            lastTime: nowSec,
            midiSamples: [midi],
            medianMidi: midi,
            peakDb: dbfs,
            sawDip: false,
            pitchShiftStreak: 0,
            pitchShiftStartTime: nowSec,
            provisionalAdded: false
          };
        } else {
          this.activeNote.lastTime = nowSec;
          this.activeNote.midiSamples.push(midi);
          if (this.activeNote.midiSamples.length > 48) {
            this.activeNote.midiSamples.shift();
          }
          this.activeNote.medianMidi = median(this.activeNote.midiSamples);
          if (dbfs > this.activeNote.peakDb) {
            this.activeNote.peakDb = dbfs;
          }
        }
      }

      // Schnelle provisorische Auslösung während einer gehaltenen neuen Note (>= 160 ms)
      if (
        this.activeNote &&
        !this.activeNote.provisionalAdded &&
        nowSec - this.activeNote.onset >= 0.16
      ) {
        this.activeNote.provisionalAdded = true;
        newCompletedOrStarted = true;
      }
    } else {
      this.silenceSec += dtSec;
      if (this.activeNote && this.silenceSec >= 0.08) {
        this.finalizeActiveNote(this.activeNote.lastTime);
        newCompletedOrStarted = true;
        this.activeNote = null;
      }
    }

    // 2. Passiver Start: Warten bis genug Noten für ein klares Song-Muster vorliegen
    if (this.status === 'waiting') {
      const windowNotes = this.getMatchWindow(6);
      if (windowNotes.length >= 3 && newCompletedOrStarted) {
        const anchorLine = this.song.lines[this.anchorLineIndex];
        const anchorTime = anchorLine ? anchorLine.startSec : 0;
        const best = this.findBestMatch(windowNotes, {
          latestTime: nowSec,
          anchorTime
        });

        const neededScore = windowNotes.length >= 5 ? 0.6 : windowNotes.length === 4 ? 0.65 : 0.78;
        if (best && best.score >= neededScore) {
          this.status = 'tracking';
          this.songTime = best.targetSongTime;
          this.tempoScale = clamp(best.tempoScale, 0.82, 1.22);
          this.confidence = best.score;
          this.lastJumpFrameTime = nowSec;
          this.mismatchStreak = 0;

          const matchedSungMidis = windowNotes.map((n) => n.midi);
          const matchedTargetMidis = [];
          for (let i = 0; i < windowNotes.length; i += 1) {
            const target = this.scoredNotes[best.startNoteIndex + i];
            if (target) matchedTargetMidis.push(target.midi);
          }

          this.emit('locked', {
            lineIndex: best.lineIndex,
            songTime: this.songTime,
            confidence: best.score,
            matchedSungMidis,
            matchedTargetMidis
          });
        }
      }
      return this.getState();
    }

    // 3. Aktives Tracking: Cursor mit angepasstem Tempo mitlaufen lassen
    this.songTime += Math.max(0, dtSec) * this.tempoScale;

    if (newCompletedOrStarted) {
      this.microAlignLocal(nowSec);
      this.checkRewindOrJump(nowSec);
    }

    if (this.songTime >= this.song.durationSec + 1.2) {
      this.status = 'finished';
      this.emit('finished', { songTime: this.songTime });
    }

    return this.getState();
  }

  finalizeActiveNote(endTime) {
    if (!this.activeNote) return;
    const duration = endTime - this.activeNote.onset;
    if (duration >= 0.065) {
      this.eventSeq += 1;
      this.sungEvents.push({
        id: this.eventSeq,
        onset: this.activeNote.onset,
        endTime,
        duration,
        midi: this.activeNote.medianMidi
      });
      if (this.sungEvents.length > 8) {
        this.sungEvents.shift();
      }
    }
  }

  getMatchWindow(maxLen = 6) {
    const notes = this.sungEvents.map((e) => ({ ...e }));
    if (this.activeNote && this.activeNote.lastTime - this.activeNote.onset >= 0.14) {
      notes.push({
        id: this.eventSeq + 1,
        onset: this.activeNote.onset,
        endTime: this.activeNote.lastTime,
        duration: this.activeNote.lastTime - this.activeNote.onset,
        midi: this.activeNote.medianMidi
      });
    }
    if (notes.length > maxLen) {
      return notes.slice(notes.length - maxLen);
    }
    return notes;
  }

  scoreCandidateAt(windowNotes, startIdx, latestTime, anchorTime = null) {
    const K = windowNotes.length;
    if (startIdx < 0 || startIdx + K > this.scoredNotes.length) return null;

    // 1. Intervall-Ähnlichkeit (Gewicht 0.55)
    let intervalSum = 0;
    for (let i = 0; i < K - 1; i += 1) {
      const dSung = windowNotes[i + 1].midi - windowNotes[i].midi;
      const dSong = this.scoredNotes[startIdx + i + 1].midi - this.scoredNotes[startIdx + i].midi;
      const err = Math.abs(dSung - dSong);
      intervalSum += Math.max(0, 1 - err / 2.5);
    }
    const intervalScore = intervalSum / Math.max(1, K - 1);

    // 2. Rhythmus- & Tempo-Ähnlichkeit (Gewicht 0.25)
    const sungIois = [];
    const songIois = [];
    let totalSungIoi = 0;
    let totalSongIoi = 0;

    for (let i = 0; i < K - 1; i += 1) {
      const sIoi = Math.max(0.08, windowNotes[i + 1].onset - windowNotes[i].onset);
      const tIoi = Math.max(
        0.08,
        this.scoredNotes[startIdx + i + 1].startSec - this.scoredNotes[startIdx + i].startSec
      );
      sungIois.push(sIoi);
      songIois.push(tIoi);
      totalSungIoi += sIoi;
      totalSongIoi += tIoi;
    }

    const rawTempoScale = totalSungIoi > 0.05 ? totalSongIoi / totalSungIoi : 1.0;
    let rhythmScore = 0;
    if (rawTempoScale >= 0.65 && rawTempoScale <= 1.55) {
      let rSum = 0;
      for (let i = 0; i < sungIois.length; i += 1) {
        const normSung = sungIois[i] / totalSungIoi;
        const normSong = songIois[i] / totalSongIoi;
        const relErr = Math.abs(normSung - normSong) / Math.max(0.06, normSong);
        rSum += Math.max(0, 1 - relErr / 0.7);
      }
      rhythmScore = rSum / sungIois.length;
    }

    // 3. Absolute Tonhöhen-Nähe unter Berücksichtigung der Oktavverschiebung (Gewicht 0.20)
    let pitchSum = 0;
    for (let i = 0; i < K; i += 1) {
      const expected = this.scoredNotes[startIdx + i].midi + this.octaveShift;
      const sung = windowNotes[i].midi;
      const directErr = Math.abs(sung - expected);
      const octDownErr = Math.abs(sung - (expected - 12)) + 1.0;
      const octUpErr = Math.abs(sung - (expected + 12)) + 1.0;
      const err = Math.min(directErr, octDownErr, octUpErr);
      pitchSum += Math.max(0, 1 - err / 3.0);
    }
    const pitchScore = pitchSum / K;

    let totalScore = 0.55 * intervalScore + 0.25 * rhythmScore + 0.2 * pitchScore;

    const firstNote = this.scoredNotes[startIdx];
    const endNote = this.scoredNotes[startIdx + K - 1];
    const clampedTempo = clamp(rawTempoScale, 0.75, 1.3);
    const elapsedInLast = Math.max(0, latestTime - windowNotes[K - 1].onset) * clampedTempo;
    const targetSongTime =
      endNote.startSec + Math.min(endNote.durationSec + 0.35, elapsedInLast);

    if (anchorTime !== null) {
      totalScore += 0.08 * Math.exp(-Math.abs(firstNote.startSec - anchorTime) / 14);
    }

    return {
      score: Math.min(1, totalScore),
      rawScore: 0.55 * intervalScore + 0.25 * rhythmScore + 0.2 * pitchScore,
      startNoteIndex: startIdx,
      endNoteIndex: startIdx + K - 1,
      targetSongTime,
      tempoScale: clampedTempo,
      lineIndex: endNote.lineIndex
    };
  }

  findBestMatch(windowNotes, { latestTime, anchorTime = null, filterFn = null } = {}) {
    const K = windowNotes.length;
    if (K < 3 || this.scoredNotes.length < K) return null;

    let best = null;
    const maxStart = this.scoredNotes.length - K;
    for (let s = 0; s <= maxStart; s += 1) {
      const candidate = this.scoreCandidateAt(windowNotes, s, latestTime, anchorTime);
      if (!candidate) continue;
      if (filterFn && !filterFn(candidate)) continue;
      if (!best || candidate.score > best.score) {
        best = candidate;
      }
    }
    return best;
  }

  microAlignLocal(nowSec) {
    const lastSung = this.sungEvents[this.sungEvents.length - 1];
    if (!lastSung || lastSung.id === this.lastEvaluatedEventId) return;
    this.lastEvaluatedEventId = lastSung.id;

    // Finde passende Note in unmittelbarer Nähe (±1.2 s) zur Feinkorrektur
    let bestNote = null;
    let bestDist = Infinity;
    for (const note of this.scoredNotes) {
      const dt = Math.abs(note.startSec - (this.songTime - lastSung.duration));
      const dPitch = Math.abs(lastSung.midi - (note.midi + this.octaveShift));
      if (dt <= 1.2 && dPitch <= 2.5 && dt < bestDist) {
        bestDist = dt;
        bestNote = note;
      }
    }

    if (bestNote) {
      const expectedNow = bestNote.startSec + (nowSec - lastSung.onset) * this.tempoScale;
      const errSec = expectedNow - this.songTime;
      if (Math.abs(errSec) <= 1.2) {
        this.songTime += errSec * 0.25;
        this.tempoScale = clamp(this.tempoScale + errSec * 0.06, 0.8, 1.25);
      }
    }
  }

  checkRewindOrJump(nowSec) {
    if (nowSec - this.lastJumpFrameTime < 1.8) return;

    const windowNotes = this.getMatchWindow(6);
    if (windowNotes.length < 4) return;

    const localBest = this.findBestMatch(windowNotes, {
      latestTime: nowSec,
      filterFn: (c) => Math.abs(c.targetSongTime - this.songTime) <= 3.5
    });

    const remoteBest = this.findBestMatch(windowNotes, {
      latestTime: nowSec,
      filterFn: (c) => Math.abs(c.targetSongTime - this.songTime) > 4.0
    });

    const localScore = localBest ? localBest.rawScore : 0;
    const remoteScore = remoteBest ? remoteBest.rawScore : 0;

    if (localScore < 0.45 && remoteScore >= 0.7 && remoteScore - localScore >= 0.24) {
      if (
        this.pendingRemoteTime !== null &&
        Math.abs(this.pendingRemoteTime - remoteBest.targetSongTime) <= 2.5
      ) {
        this.mismatchStreak += 1;
      } else {
        this.mismatchStreak = 1;
        this.pendingRemoteTime = remoteBest.targetSongTime;
      }

      if (this.mismatchStreak >= 2) {
        const prevTime = this.songTime;
        this.songTime = remoteBest.targetSongTime;
        this.tempoScale = clamp(remoteBest.tempoScale, 0.82, 1.22);
        this.confidence = remoteScore;
        this.mismatchStreak = 0;
        this.pendingRemoteTime = null;
        this.lastJumpFrameTime = nowSec;
        this.emit(this.songTime < prevTime ? 'rewind' : 'jump', {
          lineIndex: remoteBest.lineIndex,
          songTime: this.songTime,
          confidence: remoteScore
        });
      }
    } else {
      this.mismatchStreak = 0;
      this.pendingRemoteTime = null;
    }
  }

  getCurrentLineIndex() {
    const lines = this.song.lines || [];
    if (!lines.length) return 0;
    for (let i = 0; i < lines.length; i += 1) {
      const nextLine = lines[i + 1];
      const cutoff = nextLine
        ? Math.min(lines[i].endSec + 0.35, nextLine.startSec - 0.02)
        : lines[i].endSec + 0.35;
      if (this.songTime <= cutoff) {
        return i;
      }
    }
    return lines.length - 1;
  }

  getActiveNoteIndex() {
    const notes = this.song.notes || [];
    for (let i = 0; i < notes.length; i += 1) {
      if (this.songTime >= notes[i].startSec && this.songTime <= notes[i].endSec) {
        return i;
      }
    }
    return -1;
  }

  getState() {
    return {
      status: this.status,
      songTime: this.songTime,
      tempoScale: this.tempoScale,
      currentLineIndex: this.getCurrentLineIndex(),
      activeNoteIndex: this.getActiveNoteIndex(),
      confidence: this.confidence
    };
  }
}
