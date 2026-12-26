/* Schlanker, extrem stabiler Echtzeit-Pitch-Tracker im AudioWorkletProcessor (keine Allokationen in process()) */

function clamp(value, min, max) {
  return value < min ? min : value > max ? max : value;
}

const MIN_VOCAL_HZ = 75;   // ca. D2 – strenger Hochpass gegen Plosivlaute (b, d, p)
const MAX_VOCAL_HZ = 1100; // ca. C#6
const BREATHY_MAX_DIFF = 0.45; // gelockerte YIN-Schwelle für hauchige Stimme (sonst 0.28)

class VocalDspProcessor extends AudioWorkletProcessor {
  constructor() {
    super();

    this.windowSize = 2048;
    this.hopSize = Math.max(512, Math.round(sampleRate / 50));
    this.decFactor = sampleRate > 64000 ? 4 : 2;
    this.effSr = sampleRate / this.decFactor;
    this.decSize = Math.floor(this.windowSize / this.decFactor);
    this.yinWindow = Math.min(512, Math.floor(this.decSize * 0.5));
    this.minTau = Math.max(4, Math.floor(this.effSr / MAX_VOCAL_HZ));
    this.maxTau = Math.min(this.decSize - this.yinWindow - 2, Math.ceil(this.effSr / MIN_VOCAL_HZ));

    // Ringpuffer & Arbeits-Arrays vorab allokieren
    this.ring = new Float32Array(this.windowSize);
    this.ringWriteIdx = 0;
    this.samplesSinceHop = 0;
    this.filledSamples = 0;

    this.frame = new Float32Array(this.windowSize);
    this.decFrame = new Float32Array(this.decSize);
    this.yinDiff = new Float32Array(this.maxTau + 4);

    // Vorallokierte Kandidaten-Puffer für Kontinuitäts-Tracking
    this.maxCandidates = 12;
    this.candTau = new Int32Array(this.maxCandidates);
    this.candVal = new Float32Array(this.maxCandidates);
    this.candF0 = new Float32Array(this.maxCandidates);

    // Niedriges RMS-Gate, damit auch leises Singen ankommt; Rauschen sortiert YIN aus
    this.noiseFloorDb = -60.0;

    // 5-Frame-Medianfilter in MIDI-Halbtönen (nur gültige Werte), Kontinuitäts-Tracking, 25-ms-Onset & Spike-Rejector
    this.midiBuf = new Float64Array(5);
    this.midiSort = new Float64Array(5);
    this.f0Buf = this.midiBuf; // Alias für Abwärtskompatibilität
    this.midiWriteIdx = 0;
    this.medianCount = 0;
    this.voicedStreak = 0;
    this.prevVoicedF0 = 0;
    this.lastAcceptedF0 = 0;
    this.unvoicedGapFrames = 0;
    this.onsetTimeSec = -1;
    this.onsetRefF0 = 0;
    this.pendingJumpF0 = 0;
    this.pendingJumpCount = 0;

    this.port.onmessage = (event) => {
      const msg = event.data;
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'config') {
        if (Number.isFinite(msg.noiseFloorDb)) {
          this.noiseFloorDb = msg.noiseFloorDb;
        }
      } else if (msg.type === 'reset') {
        this.resetTrackingState();
      }
    };
  }

  resetTrackingState() {
    this.voicedStreak = 0;
    this.prevVoicedF0 = 0;
    this.lastAcceptedF0 = 0;
    this.unvoicedGapFrames = 0;
    this.onsetTimeSec = -1;
    this.onsetRefF0 = 0;
    this.pendingJumpF0 = 0;
    this.pendingJumpCount = 0;
    this.midiWriteIdx = 0;
    this.medianCount = 0;
    this.samplesSinceHop = 0;
    this.filledSamples = 0;
    this.ringWriteIdx = 0;
    this.ring.fill(0);
    for (let i = 0; i < 5; i += 1) {
      this.midiBuf[i] = 0;
      this.midiSort[i] = 0;
    }
  }

  medianOfLastFrames() {
    const n = this.medianCount;
    if (n <= 0) return null;
    for (let i = 0; i < n; i += 1) {
      const idx = (this.midiWriteIdx - 1 - i + 5) % 5;
      this.midiSort[i] = this.midiBuf[idx];
    }
    for (let i = 1; i < n; i += 1) {
      const key = this.midiSort[i];
      let j = i - 1;
      while (j >= 0 && this.midiSort[j] > key) {
        this.midiSort[j + 1] = this.midiSort[j];
        j -= 1;
      }
      this.midiSort[j + 1] = key;
    }
    if ((n & 1) === 1) {
      return this.midiSort[n >> 1];
    }
    const hi = n >> 1;
    return 0.5 * (this.midiSort[hi - 1] + this.midiSort[hi]);
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || !input.length || !input[0]) return true;

    const channel = input[0];
    const len = channel.length;

    for (let i = 0; i < len; i += 1) {
      this.ring[this.ringWriteIdx] = channel[i];
      this.ringWriteIdx = (this.ringWriteIdx + 1) & (this.windowSize - 1);
      if (this.filledSamples < this.windowSize) {
        this.filledSamples += 1;
      }
      this.samplesSinceHop += 1;

      if (this.samplesSinceHop >= this.hopSize && this.filledSamples >= this.windowSize) {
        this.samplesSinceHop = 0;
        this.analyzeFrame();
      }
    }

    return true;
  }

  emitUnvoiced(rms, dbfs, clarity) {
    this.voicedStreak = 0;
    this.unvoicedGapFrames += 1;
    // Kurze Konsonantenlücken (< 5 Frames ≈ 100 ms) behalten Kontinuität; längere Pausen setzen zurück
    if (this.unvoicedGapFrames >= 5) {
      this.prevVoicedF0 = 0;
      this.lastAcceptedF0 = 0;
      this.medianCount = 0;
      this.midiWriteIdx = 0;
      this.pendingJumpF0 = 0;
      this.pendingJumpCount = 0;
      this.onsetTimeSec = -1;
      this.onsetRefF0 = 0;
    }
    this.port.postMessage({
      voiced: false,
      f0: null,
      midi: null,
      nearestMidi: null,
      cents: 0,
      clarity,
      rms,
      dbfs,
      timestamp: currentTime
    });
  }

  emitSpikeSuppressed(rms, dbfs, clarity) {
    // 1-Frame-Ausreißer ignorieren, ohne gültige Gesangs-Historie zu löschen
    this.port.postMessage({
      voiced: false,
      f0: null,
      midi: null,
      nearestMidi: null,
      cents: 0,
      clarity,
      rms,
      dbfs,
      timestamp: currentTime
    });
  }

  analyzeFrame() {
    const N = this.windowSize;
    let writeIdx = this.ringWriteIdx;
    let sumSq = 0;
    let mean = 0;

    for (let i = 0; i < N; i += 1) {
      const sample = this.ring[writeIdx];
      this.frame[i] = sample;
      mean += sample;
      writeIdx = (writeIdx + 1) & (N - 1);
    }
    mean /= N;

    for (let i = 0; i < N; i += 1) {
      const v = this.frame[i] - mean;
      this.frame[i] = v;
      sumSq += v * v;
    }

    const rms = Math.sqrt(sumSq / N);
    const dbfs = 20 * Math.log10(Math.max(rms, 1e-7));

    if (dbfs < this.noiseFloorDb) {
      this.emitUnvoiced(rms, dbfs, 0);
      return;
    }

    const yinResult = this.detectPitchYin();
    if (
      !yinResult.voiced ||
      !Number.isFinite(yinResult.f0) ||
      yinResult.f0 < MIN_VOCAL_HZ ||
      yinResult.f0 > MAX_VOCAL_HZ
    ) {
      this.emitUnvoiced(rms, dbfs, yinResult.clarity);
      return;
    }

    let candidateF0 = yinResult.f0;

    // 25-ms-Konsonanten-Onset-Filter (Schwellenwert 0.78 für laufenden Gesang)
    if (this.voicedStreak === 0 && this.unvoicedGapFrames >= 5) {
      if (yinResult.clarity < 0.78 && candidateF0 < 115) {
        this.emitUnvoiced(rms, dbfs, yinResult.clarity);
        return;
      }
      this.onsetTimeSec = currentTime;
      this.onsetRefF0 = candidateF0;
    } else if (this.voicedStreak === 0) {
      this.onsetTimeSec = currentTime;
      this.onsetRefF0 = this.lastAcceptedF0 > 0 ? this.lastAcceptedF0 : candidateF0;
    } else if (this.onsetTimeSec >= 0) {
      const elapsedOnsetMs = (currentTime - this.onsetTimeSec) * 1000;
      if (elapsedOnsetMs >= 0 && elapsedOnsetMs <= 25 && this.onsetRefF0 > 0) {
        const dropSemi = 12 * Math.log2(this.onsetRefF0 / candidateF0);
        if (dropSemi >= 7.0 && yinResult.clarity < 0.78) {
          this.emitSpikeSuppressed(rms, dbfs, yinResult.clarity);
          return;
        }
      }
    }

    // Spike-Rejector: Sprünge > ±7 Halbtöne erst nach 2 aufeinanderfolgenden Frames bestätigen
    if (this.lastAcceptedF0 > 0) {
      const jumpSemi = Math.abs(12 * Math.log2(candidateF0 / this.lastAcceptedF0));
      if (jumpSemi > 7.0) {
        const matchesPending =
          this.pendingJumpF0 > 0 &&
          Math.abs(12 * Math.log2(candidateF0 / this.pendingJumpF0)) <= 3.0;

        if (matchesPending) {
          this.pendingJumpCount += 1;
          this.pendingJumpF0 = candidateF0;
          if (this.pendingJumpCount < 2) {
            this.emitSpikeSuppressed(rms, dbfs, yinResult.clarity);
            return;
          }
          // Echter Oktav-/Registersprung nach 2 Frames bestätigt -> Median sauber neu starten
          this.pendingJumpCount = 0;
          this.pendingJumpF0 = 0;
          this.medianCount = 0;
          this.midiWriteIdx = 0;
        } else {
          this.pendingJumpF0 = candidateF0;
          this.pendingJumpCount = 1;
          this.emitSpikeSuppressed(rms, dbfs, yinResult.clarity);
          return;
        }
      } else {
        this.pendingJumpCount = 0;
        this.pendingJumpF0 = 0;
      }
    }

    // 5-Frame-Medianfilter in MIDI-Halbtönen ausschließlich mit gültigen Werten füttern (niemals 0 oder null)
    const rawMidi = 69 + 12 * Math.log2(candidateF0 / 440);
    if (!Number.isFinite(rawMidi)) {
      this.emitUnvoiced(rms, dbfs, yinResult.clarity);
      return;
    }

    this.midiBuf[this.midiWriteIdx] = rawMidi;
    this.midiWriteIdx = (this.midiWriteIdx + 1) % 5;
    if (this.medianCount < 5) {
      this.medianCount += 1;
    }
    this.voicedStreak += 1;
    this.unvoicedGapFrames = 0;

    const midi = this.medianOfLastFrames();
    if (!Number.isFinite(midi)) {
      this.emitUnvoiced(rms, dbfs, yinResult.clarity);
      return;
    }

    const smoothF0 = 440 * Math.pow(2, (midi - 69) / 12);
    if (!Number.isFinite(smoothF0) || smoothF0 < MIN_VOCAL_HZ || smoothF0 > MAX_VOCAL_HZ) {
      this.emitUnvoiced(rms, dbfs, yinResult.clarity);
      return;
    }

    this.prevVoicedF0 = smoothF0;
    this.lastAcceptedF0 = smoothF0;

    const nearestMidi = Math.round(midi);
    const cents = (midi - nearestMidi) * 100;

    this.port.postMessage({
      voiced: true,
      f0: smoothF0,
      midi,
      nearestMidi,
      cents,
      clarity: yinResult.clarity,
      rms,
      dbfs,
      timestamp: currentTime
    });
  }

  /** Hauchige Frames gelten nur nahe am zuletzt gesungenen Ton (±2 Halbtöne) – so entstehen keine Oktavfehler. */
  isNearHistory(f0) {
    return this.prevVoicedF0 > 0 && Math.abs(12 * Math.log2(f0 / this.prevVoicedF0)) <= 2;
  }

  detectPitchYin() {
    const decFactor = this.decFactor;
    const decSize = this.decSize;
    const N = this.windowSize;

    for (let i = 0; i < decSize; i += 1) {
      const base = i * decFactor;
      if (decFactor === 2) {
        const prev = base > 0 ? this.frame[base - 1] : this.frame[base];
        const next = base + 1 < N ? this.frame[base + 1] : this.frame[base];
        this.decFrame[i] = 0.25 * prev + 0.5 * this.frame[base] + 0.25 * next;
      } else {
        this.decFrame[i] =
          0.25 *
          (this.frame[base] +
            this.frame[base + 1] +
            this.frame[base + 2] +
            this.frame[base + 3]);
      }
    }

    const W = this.yinWindow;
    const minTau = this.minTau;
    const maxTau = this.maxTau;
    const diff = this.yinDiff;

    diff[0] = 1;
    let runningSum = 0;

    for (let tau = 1; tau <= maxTau; tau += 1) {
      let sum = 0;
      for (let j = 0; j < W; j += 1) {
        const d = this.decFrame[j] - this.decFrame[j + tau];
        sum += d * d;
      }
      runningSum += sum;
      diff[tau] = runningSum > 1e-12 ? (sum * tau) / runningSum : 1;
    }

    const hasHistory = this.prevVoicedF0 > 0 && this.unvoicedGapFrames < 5;
    let candCount = 0;
    for (let tau = minTau + 1; tau < maxTau; tau += 1) {
      if (diff[tau] < (hasHistory ? BREATHY_MAX_DIFF : 0.28) && diff[tau] < diff[tau - 1] && diff[tau] <= diff[tau + 1]) {
        while (tau + 1 < maxTau && diff[tau + 1] <= diff[tau]) {
          tau += 1;
        }
        let betterTau = tau;
        if (tau > minTau && tau < maxTau) {
          const s0 = diff[tau - 1];
          const s1 = diff[tau];
          const s2 = diff[tau + 1];
          const denom = 2 * (2 * s1 - s2 - s0);
          if (Math.abs(denom) > 1e-9) {
            const delta = (s2 - s0) / denom;
            if (Math.abs(delta) < 1) {
              betterTau = tau + delta;
            }
          }
        }
        const f0 = this.effSr / betterTau;
        if (
          Number.isFinite(f0) &&
          f0 >= MIN_VOCAL_HZ &&
          f0 <= MAX_VOCAL_HZ &&
          candCount < this.maxCandidates &&
          (diff[tau] < 0.28 || this.isNearHistory(f0))
        ) {
          this.candTau[candCount] = tau;
          this.candVal[candCount] = diff[tau];
          this.candF0[candCount] = f0;
          candCount += 1;
        }
      }
    }

    if (candCount === 0) {
      let minVal = 1;
      let globalTau = minTau;
      for (let tau = minTau; tau <= maxTau; tau += 1) {
        if (diff[tau] < minVal) {
          minVal = diff[tau];
          globalTau = tau;
        }
      }
      const f0 = this.effSr / globalTau;
      if (minVal < 0.28 && Number.isFinite(f0) && f0 >= MIN_VOCAL_HZ && f0 <= MAX_VOCAL_HZ) {
        this.candTau[0] = globalTau;
        this.candVal[0] = minVal;
        this.candF0[0] = f0;
        candCount = 1;
      }
    }

    if (candCount === 0) {
      return { voiced: false, f0: null, clarity: 0 };
    }

    let bestIdx = 0;
    let bestCost = Infinity;

    for (let i = 0; i < candCount; i += 1) {
      const rawVal = this.candVal[i];
      const f0 = this.candF0[i];
      const tau = this.candTau[i];
      let cost = rawVal;

      let isSubharmonicEcho = false;
      for (let j = 0; j < candCount; j += 1) {
        if (j === i) continue;
        const ratio = this.candF0[j] / f0;
        const mult = Math.round(ratio);
        if (mult >= 2 && mult <= 8 && Math.abs(ratio - mult) <= 0.045 * mult && this.candVal[j] < 0.08) {
          isSubharmonicEcho = true;
          break;
        }
      }

      if (isSubharmonicEcho) {
        cost += 0.25;
      } else if (hasHistory) {
        const distSemi = Math.abs(12 * Math.log2(f0 / this.prevVoicedF0));
        if (distSemi <= 5.0) {
          cost -= 0.12 * (1 - distSemi / 5.0);
        } else if (Math.abs(distSemi - 12.0) <= 1.3) {
          cost += 0.16;
        } else {
          cost += 0.05;
        }
      } else {
        cost += 0.015 * (tau / maxTau);
      }

      if (cost < bestCost) {
        bestCost = cost;
        bestIdx = i;
      }
    }

    const chosenVal = this.candVal[bestIdx];
    const chosenF0 = this.candF0[bestIdx];
    const clarity = clamp(1 - chosenVal, 0, 1);

    const minClarity = !hasHistory
      ? 0.78
      : this.isNearHistory(chosenF0)
        ? 1 - BREATHY_MAX_DIFF
        : 0.74;
    if (
      clarity < minClarity ||
      !Number.isFinite(chosenF0) ||
      chosenF0 < MIN_VOCAL_HZ ||
      chosenF0 > MAX_VOCAL_HZ
    ) {
      return { voiced: false, f0: null, clarity };
    }

    return { voiced: true, f0: chosenF0, clarity };
  }
}

registerProcessor('vocal-dsp-processor', VocalDspProcessor);
