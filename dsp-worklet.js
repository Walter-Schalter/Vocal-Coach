/* Echtzeit-Audio-DSP-Core im AudioWorkletProcessor (keine Allokationen in process()) */

function clamp(value, min, max) {
  return value < min ? min : value > max ? max : value;
}

class VocalDspProcessor extends AudioWorkletProcessor {
  constructor() {
    super();

    this.windowSize = 2048;
    this.halfWindow = this.windowSize >> 1;
    this.hopSize = Math.max(512, Math.round(sampleRate / 50));
    this.decFactor = sampleRate > 64000 ? 4 : 2;
    this.effSr = sampleRate / this.decFactor;
    this.decSize = Math.floor(this.windowSize / this.decFactor);
    this.yinWindow = Math.min(512, Math.floor(this.decSize * 0.5));
    this.minTau = Math.max(4, Math.floor(this.effSr / 1100));
    this.maxTau = Math.min(this.decSize - this.yinWindow - 2, Math.ceil(this.effSr / 65));

    // Ringpuffer & Arbeits-Arrays vorab allokieren
    this.ring = new Float32Array(this.windowSize);
    this.ringWriteIdx = 0;
    this.samplesSinceHop = 0;
    this.filledSamples = 0;

    this.frame = new Float32Array(this.windowSize);
    this.decFrame = new Float32Array(this.decSize);
    this.yinDiff = new Float32Array(this.maxTau + 4);

    // Hann-Fenster & Radix-2 FFT-Tabellen vorab berechnen
    this.hann = new Float32Array(this.windowSize);
    for (let i = 0; i < this.windowSize; i += 1) {
      this.hann[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (this.windowSize - 1)));
    }

    this.fftReal = new Float32Array(this.windowSize);
    this.fftImag = new Float32Array(this.windowSize);
    this.mag = new Float32Array(this.halfWindow);

    this.bitRev = new Uint16Array(this.windowSize);
    const bits = Math.round(Math.log2(this.windowSize));
    for (let i = 0; i < this.windowSize; i += 1) {
      let x = i;
      let y = 0;
      for (let b = 0; b < bits; b += 1) {
        y = (y << 1) | (x & 1);
        x >>= 1;
      }
      this.bitRev[i] = y;
    }

    this.twiddleCos = new Float32Array(this.halfWindow);
    this.twiddleSin = new Float32Array(this.halfWindow);
    for (let i = 0; i < this.halfWindow; i += 1) {
      const angle = (-2 * Math.PI * i) / this.windowSize;
      this.twiddleCos[i] = Math.cos(angle);
      this.twiddleSin[i] = Math.sin(angle);
    }

    // Kalibrierungs-Standardwerte (werden per Port aktualisiert)
    this.passaggioHz = 246.94; // B3
    this.chestSpectralRatio = 4.0;
    this.passaggioSpectralRatio = -1.0;
    this.headSpectralRatio = -6.0;
    this.noiseFloorDb = -45.0;

    // Glättung & 3-Frame-Medianfilter gegen Oktavsprünge
    this.f0Hist = [0, 0, 0];
    this.voicedStreak = 0;
    this.emaHeadScore = 0.25;
    this.emaHnr = 14.0;
    this.hasEma = false;

    this.port.onmessage = (event) => {
      const msg = event.data;
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'calibration') {
        if (Number.isFinite(msg.passaggioHz) && msg.passaggioHz > 60) {
          this.passaggioHz = msg.passaggioHz;
        }
        if (Number.isFinite(msg.chestSpectralRatio)) {
          this.chestSpectralRatio = msg.chestSpectralRatio;
        }
        if (Number.isFinite(msg.passaggioSpectralRatio)) {
          this.passaggioSpectralRatio = msg.passaggioSpectralRatio;
        }
        if (Number.isFinite(msg.headSpectralRatio)) {
          this.headSpectralRatio = msg.headSpectralRatio;
        }
        if (Number.isFinite(msg.noiseFloorDb)) {
          this.noiseFloorDb = msg.noiseFloorDb;
        }
      } else if (msg.type === 'reset') {
        this.voicedStreak = 0;
        this.hasEma = false;
        this.f0Hist[0] = 0;
        this.f0Hist[1] = 0;
        this.f0Hist[2] = 0;
      }
    };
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

  analyzeFrame() {
    const N = this.windowSize;
    let writeIdx = this.ringWriteIdx;
    let sumSq = 0;
    let mean = 0;

    // Ringpuffer linearisieren und DC-Offset schätzen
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
      this.voicedStreak = 0;
      this.port.postMessage({
        voiced: false,
        f0: 0,
        confidence: 0,
        rms,
        dbfs,
        register: null,
        hnr: 0,
        spectralRatio: 0,
        strainRisk: 0,
        timestamp: currentTime
      });
      return;
    }

    // 1. YIN-Tonhöhenerkennung auf dezimiertem Signal
    const yinResult = this.detectPitchYin();
    if (!yinResult.voiced) {
      this.voicedStreak = 0;
      this.port.postMessage({
        voiced: false,
        f0: 0,
        confidence: yinResult.confidence,
        rms,
        dbfs,
        register: null,
        hnr: 0,
        spectralRatio: 0,
        strainRisk: 0,
        timestamp: currentTime
      });
      return;
    }

    // 3-Frame-Medianfilter gegen einzelne Oktav-Ausreißer
    this.f0Hist[0] = this.f0Hist[1];
    this.f0Hist[1] = this.f0Hist[2];
    this.f0Hist[2] = yinResult.f0;
    this.voicedStreak += 1;

    let smoothF0 = yinResult.f0;
    if (this.voicedStreak >= 3) {
      const a = this.f0Hist[0];
      const b = this.f0Hist[1];
      const c = this.f0Hist[2];
      smoothF0 = a + b + c - Math.min(a, b, c) - Math.max(a, b, c);
    }

    // 2. FFT für Stimmregister (H1 vs. H2/H3) und Hochfrequenz-Hauchigkeit
    this.computeFftMagnitudes();
    const h1 = this.peakMagAtHz(smoothF0);
    const h2 = this.peakMagAtHz(smoothF0 * 2);
    const h3 = this.peakMagAtHz(smoothF0 * 3);
    const h23 = Math.hypot(h2, h3);
    const spectralRatio = 20 * Math.log10((h23 + 1e-9) / (h1 + 1e-9));

    // Register-Klassifikation relativ zum kalibrierten Passaggio
    const semiFromPassaggio = 12 * Math.log2(smoothF0 / this.passaggioHz);
    const pitchFactor = clamp((semiFromPassaggio + 4) / 8, 0, 1);
    const span = Math.max(4, this.chestSpectralRatio - this.headSpectralRatio);
    const spectralFactor = clamp((this.chestSpectralRatio - spectralRatio) / span, 0, 1);
    const rawHeadScore = 0.55 * pitchFactor + 0.45 * spectralFactor;

    // 3. HNR (Harmonics-to-Noise Ratio) gegen Luftanteil/Hauchigkeit
    const rawHnr = this.computeHnrDb(smoothF0);

    if (!this.hasEma) {
      this.emaHeadScore = rawHeadScore;
      this.emaHnr = rawHnr;
      this.hasEma = true;
    } else {
      this.emaHeadScore = 0.75 * this.emaHeadScore + 0.25 * rawHeadScore;
      this.emaHnr = 0.75 * this.emaHnr + 0.25 * rawHnr;
    }

    let register = 'Brust';
    if (this.emaHeadScore > 0.64) {
      register = 'Kopf';
    } else if (this.emaHeadScore >= 0.36) {
      register = 'Mix';
    }

    // Press-Risiko in der Höhe: oberhalb des Passaggio mit schwerer Brust-Obertonlast und hoher Lautstärke
    let strainRisk = 0;
    if (semiFromPassaggio >= -1 && spectralFactor < 0.35 && dbfs > -24) {
      const pitchPush = clamp((semiFromPassaggio + 1) / 5, 0.2, 1);
      const chestHeavy = clamp((0.35 - spectralFactor) / 0.35, 0, 1);
      const loudPush = clamp((dbfs + 24) / 14, 0.2, 1);
      strainRisk = clamp(pitchPush * 0.45 + chestHeavy * 0.35 + loudPush * 0.2, 0, 1);
    }

    this.port.postMessage({
      voiced: true,
      f0: smoothF0,
      confidence: yinResult.confidence,
      rms,
      dbfs,
      register,
      hnr: this.emaHnr,
      spectralRatio,
      strainRisk,
      timestamp: currentTime
    });
  }

  detectPitchYin() {
    const decFactor = this.decFactor;
    const decSize = this.decSize;
    const N = this.windowSize;

    // Sanfter Tiefpass + Dezimierung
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

    // Absoluter Schwellenwert 0.15 nach YIN-Standard
    let bestTau = -1;
    for (let tau = minTau; tau <= maxTau; tau += 1) {
      if (diff[tau] < 0.15) {
        while (tau + 1 <= maxTau && diff[tau + 1] < diff[tau]) {
          tau += 1;
        }
        bestTau = tau;
        break;
      }
    }

    let minVal = 1;
    if (bestTau === -1) {
      let globalTau = minTau;
      for (let tau = minTau; tau <= maxTau; tau += 1) {
        if (diff[tau] < minVal) {
          minVal = diff[tau];
          globalTau = tau;
        }
      }
      if (minVal < 0.25) {
        bestTau = globalTau;
      }
    } else {
      minVal = diff[bestTau];
    }

    const confidence = clamp(1 - minVal, 0, 1);
    if (bestTau === -1 || confidence < 0.78) {
      return { voiced: false, f0: 0, confidence };
    }

    // Parabolische Interpolation für Sub-Sample-Genauigkeit
    let betterTau = bestTau;
    if (bestTau > minTau && bestTau < maxTau) {
      const s0 = diff[bestTau - 1];
      const s1 = diff[bestTau];
      const s2 = diff[bestTau + 1];
      const denom = 2 * (2 * s1 - s2 - s0);
      if (Math.abs(denom) > 1e-9) {
        const delta = (s2 - s0) / denom;
        if (Math.abs(delta) < 1) {
          betterTau = bestTau + delta;
        }
      }
    }

    const f0 = this.effSr / betterTau;
    if (!Number.isFinite(f0) || f0 < 65 || f0 > 1100) {
      return { voiced: false, f0: 0, confidence: 0 };
    }

    return { voiced: true, f0, confidence };
  }

  computeFftMagnitudes() {
    const N = this.windowSize;
    for (let i = 0; i < N; i += 1) {
      const rev = this.bitRev[i];
      this.fftReal[rev] = this.frame[i] * this.hann[i];
      this.fftImag[rev] = 0;
    }

    for (let size = 2; size <= N; size <<= 1) {
      const half = size >> 1;
      const step = N / size;
      for (let i = 0; i < N; i += size) {
        let k = 0;
        for (let j = i; j < i + half; j += 1) {
          const l = j + half;
          const cos = this.twiddleCos[k];
          const sin = this.twiddleSin[k];
          const tr = this.fftReal[l] * cos - this.fftImag[l] * sin;
          const ti = this.fftReal[l] * sin + this.fftImag[l] * cos;
          this.fftReal[l] = this.fftReal[j] - tr;
          this.fftImag[l] = this.fftImag[j] - ti;
          this.fftReal[j] += tr;
          this.fftImag[j] += ti;
          k += step;
        }
      }
    }

    const halfN = this.halfWindow;
    for (let i = 0; i < halfN; i += 1) {
      this.mag[i] = Math.hypot(this.fftReal[i], this.fftImag[i]);
    }
  }

  peakMagAtHz(targetHz) {
    const binHz = sampleRate / this.windowSize;
    const center = Math.round(targetHz / binHz);
    if (center <= 0 || center >= this.halfWindow - 1) return 1e-9;

    const lo = Math.max(1, center - 2);
    const hi = Math.min(this.halfWindow - 2, center + 2);
    let bestBin = lo;
    let bestVal = this.mag[lo];
    for (let k = lo + 1; k <= hi; k += 1) {
      if (this.mag[k] > bestVal) {
        bestVal = this.mag[k];
        bestBin = k;
      }
    }

    const m0 = this.mag[bestBin - 1];
    const m1 = this.mag[bestBin];
    const m2 = this.mag[bestBin + 1];
    const denom = m0 - 2 * m1 + m2;
    if (Math.abs(denom) > 1e-9) {
      const p = (0.5 * (m0 - m2)) / denom;
      if (Math.abs(p) < 1) {
        return Math.max(bestVal, m1 - 0.25 * (m0 - m2) * p);
      }
    }
    return Math.max(bestVal, 1e-9);
  }

  computeHnrDb(f0) {
    const N = this.windowSize;
    const tau0 = Math.round(sampleRate / f0);
    let timeHnrDb = 12;

    if (tau0 >= 8 && tau0 < N - 64) {
      const limit = N - tau0;
      let acf = 0;
      let e1 = 0;
      let e2 = 0;
      for (let i = 0; i < limit; i += 1) {
        const a = this.frame[i];
        const b = this.frame[i + tau0];
        acf += a * b;
        e1 += a * a;
        e2 += b * b;
      }
      const denom = Math.sqrt(e1 * e2);
      const r0 = denom > 1e-12 ? clamp(acf / denom, 0.01, 0.995) : 0.5;
      timeHnrDb = 10 * Math.log10(r0 / (1 - r0));
    }

    // Spektrales Verhältnis zwischen Oberton-Spitzen und Zwischenrauschen (1500–4800 Hz)
    const binHz = sampleRate / N;
    const minBin = Math.max(4, Math.floor(1500 / binHz));
    const maxBin = Math.min(this.halfWindow - 2, Math.ceil(4800 / binHz));
    let harmEnergy = 1e-9;
    let noiseEnergy = 1e-9;
    const halfHarmBins = Math.max(1, Math.round(1.15));

    for (let k = minBin; k <= maxBin; k += 1) {
      const freq = k * binHz;
      const harmonicOrder = Math.round(freq / f0);
      const distHz = Math.abs(freq - harmonicOrder * f0);
      const p = this.mag[k] * this.mag[k];
      if (distHz <= halfHarmBins * binHz) {
        harmEnergy += p;
      } else {
        noiseEnergy += p;
      }
    }

    const hfHnrDb = 10 * Math.log10(harmEnergy / noiseEnergy);
    return 0.65 * timeHnrDb + 0.35 * clamp(hfHnrDb + 6, -5, 28);
  }
}

registerProcessor('vocal-dsp-processor', VocalDspProcessor);
