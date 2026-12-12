/* Akustisches Regelwerk für Live-Coaching & Post-Take-Auswertung (100 % Deutsch) */

import { computeCentsDiff, computeShiftedTargetMidi, hzToMidi } from './ultrastar-parser.js';

export const MIN_DISPLAY_MS = 2500;
export const HNR_BREATHY_MAX_DB = 4.2;
export const BREATHY_MIN_DURATION_MS = 900;
export const BREATHY_MIN_DBFS = -34;
export const PHRASE_TAIL_MS = 350;
export const PHRASE_DROP_MIN_DB = 8;
export const PHRASE_DROP_MIN_CENTS = 25;

export const COACH_TIPS = {
  strain_high: {
    id: 'strain_high',
    priority: 1,
    severity: 'danger',
    title: 'Weniger Druck in der Höhe',
    text: 'Nicht in der Höhe pressen – leichter werden und Richtung Kopfstimme wechseln.',
    exercise:
      'Übung: Singe die hohe Stelle einmal leise auf „Wu“ oder „Mi“ wie ein Gähnen, ohne lauter zu werden.'
  },
  breathy: {
    id: 'breathy',
    priority: 2,
    severity: 'warn',
    title: 'Klarerer Stimmsitz (weniger Luft)',
    text: 'Zu hauchig – setz den Ton klarer an (wie ein kurzes ‚Hm!‘), nicht flüstern.',
    exercise:
      'Übung: Starte die Phrase zwei Mal mit einem weichen, aber deutlichen „Mm-aah“, um Luftverlust zu stoppen.'
  },
  phrase_drop: {
    id: 'phrase_drop',
    priority: 3,
    severity: 'warn',
    title: 'Phrasen-Ende stabil halten',
    text: 'Spannung bis nach der letzten Silbe halten – Ton sackt am Ende ab.',
    exercise:
      'Übung: Lege eine Hand locker auf den Bauch und halte den letzten Ton gefühlt eine halbe Sekunde länger.'
  },
  pitch_flat: {
    id: 'pitch_flat',
    priority: 4,
    severity: 'warn',
    title: 'Tonhöhe leicht anheben',
    text: 'Etwas zu tief – inneres Lächeln, Ton heller denken.',
    exercise:
      'Übung: Hebe beim Singen innerlich die Wangenknochen leicht an und stell dir den Ton etwas weiter vorn vor.'
  },
  pitch_sharp: {
    id: 'pitch_sharp',
    priority: 4,
    severity: 'warn',
    title: 'Spannung im Kiefer lösen',
    text: 'Etwas zu hoch – Kiefer und Zunge locker lassen.',
    exercise:
      'Übung: Lass den Unterkiefer vor dem Einsatz schwer nach unten fallen und singe den Ton weicher an.'
  },
  on_target: {
    id: 'on_target',
    priority: 5,
    severity: 'good',
    title: 'Stabile Tonführung',
    text: 'Sauber getroffen – entspannt weiteratmen und im Fluss bleiben.',
    exercise:
      'Weiter so! Achte beim nächsten Durchgang auf noch geschmeidigere Übergänge zwischen den Wörtern.'
  },
  waiting: {
    id: 'waiting',
    priority: 6,
    severity: 'neutral',
    title: 'Bereit für deinen Einsatz',
    text: 'Singe einfach los – ich erkenne automatisch, wo du im Song bist.',
    exercise:
      'Tipp: Starte einfach mit deiner Musik im Kopfhörer – die App synchronisiert sich nach wenigen Tönen.'
  }
};

function median(values) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[mid - 1] + sorted[mid]) / 2
    : sorted[mid];
}

export class CoachEngine {
  constructor() {
    this.reset();
  }

  reset() {
    this.activeTip = COACH_TIPS.waiting;
    this.activeTipSinceMs = null;

    this.rollingFrames = [];
    this.breathyStartMs = null;
    this.lastBreathyVoicedMs = null;

    this.phraseFrames = [];
    this.lastVoicedMs = null;
    this.phraseEvaluatedForSilence = true;
    this.phraseDropUntilMs = -Infinity;

    // Treffer-Statistik für Auswertung
    this.scoredSamples = 0;
    this.hitSamples = 0;
    this.closeSamples = 0;
    this.missSamples = 0;

    this.voicedSamples = 0;
    this.breathyVoicedSamples = 0;
    this.strainVoicedSamples = 0;

    this.phraseTotal = 0;
    this.phraseStable = 0;

    // Häufigkeit je Problem-Typ (entprellt pro ~1.5 s Ereignis)
    this.issueCounts = {
      strain_high: 0,
      breathy: 0,
      phrase_drop: 0,
      pitch_flat: 0,
      pitch_sharp: 0
    };
    this.lastIssueLoggedMs = {
      strain_high: -Infinity,
      breathy: -Infinity,
      phrase_drop: -Infinity,
      pitch_flat: -Infinity,
      pitch_sharp: -Infinity
    };

    // Für die Piano-Roll-Farbe je gesungenem Frame
    this.lastIntonationState = 'neutral';
    this.lastCents = 0;
    this.lastTargetMidiShifted = null;
  }

  logIssueEvent(ruleId, nowMs) {
    if (!(ruleId in this.issueCounts)) return;
    if (nowMs - this.lastIssueLoggedMs[ruleId] >= 1500) {
      this.issueCounts[ruleId] += 1;
      this.lastIssueLoggedMs[ruleId] = nowMs;
    }
  }

  evaluateEndedPhrase(nowMs) {
    if (this.phraseEvaluatedForSilence || this.lastVoicedMs === null) return;
    const endMs = this.lastVoicedMs;
    if (nowMs - endMs < 80) return;

    this.phraseEvaluatedForSilence = true;
    const startMs = this.phraseFrames.length ? this.phraseFrames[0].nowMs : endMs;
    if (endMs - startMs >= 450 && this.phraseFrames.length >= 7) {
      const body = this.phraseFrames.filter(
        (f) => f.nowMs >= endMs - 1150 && f.nowMs <= endMs - PHRASE_TAIL_MS
      );
      const tail = this.phraseFrames.filter(
        (f) => f.nowMs > endMs - PHRASE_TAIL_MS && f.nowMs <= endMs
      );

      if (body.length >= 4 && tail.length >= 3) {
        const tailFinal = tail.slice(Math.floor(tail.length / 2));
        const bodyDb = median(body.map((f) => f.dbfs));
        const tailEndDb = median(tailFinal.map((f) => f.dbfs));
        const dbDrop = bodyDb - tailEndDb;

        const bodyCents = body.map((f) => f.cents).filter((c) => c !== null);
        const tailCents = tailFinal.map((f) => f.cents).filter((c) => c !== null);

        let pitchDropCents = 0;
        if (bodyCents.length >= 3 && tailCents.length >= 2) {
          pitchDropCents = median(bodyCents) - median(tailCents);
        } else {
          pitchDropCents =
            (median(body.map((f) => f.midi)) - median(tailFinal.map((f) => f.midi))) * 100;
        }

        const dropped =
          dbDrop > PHRASE_DROP_MIN_DB &&
          pitchDropCents > PHRASE_DROP_MIN_CENTS &&
          pitchDropCents <= 250;

        this.phraseTotal += 1;
        if (!dropped) {
          this.phraseStable += 1;
        } else {
          this.phraseDropUntilMs = nowMs + 1600;
          this.logIssueEvent('phrase_drop', nowMs);
        }
      }
    }

    this.phraseFrames = [];
  }

  update({
    nowMs = Date.now(),
    status = 'waiting',
    dspFrame = null,
    targetNote = null,
    octaveShift = 0,
    voiceProfile = null,
    mode = 'notes'
  }) {
    if (status === 'waiting' || status === 'idle') {
      const changed = this.activeTip.id !== COACH_TIPS.waiting.id;
      this.activeTip = COACH_TIPS.waiting;
      this.activeTipSinceMs = null;
      this.lastIntonationState = 'neutral';
      this.lastCents = 0;
      this.lastTargetMidiShifted = null;
      return {
        ...this.activeTip,
        changed,
        cents: 0,
        intonationState: 'neutral',
        targetMidiShifted: null
      };
    }

    if (status === 'paused' || status === 'finished') {
      if (status === 'finished') {
        this.evaluateEndedPhrase(nowMs + 120);
      }
      return {
        ...this.activeTip,
        changed: false,
        cents: this.lastCents,
        intonationState: this.lastIntonationState,
        targetMidiShifted: this.lastTargetMidiShifted
      };
    }

    const profile = voiceProfile || { passaggioMidi: 58 };
    const passaggioMidi = Number.isFinite(profile.passaggioMidi) ? profile.passaggioMidi : 58;

    const voiced = Boolean(dspFrame && dspFrame.voiced && dspFrame.f0 > 0);
    const sungMidi = voiced
      ? Number.isFinite(dspFrame.midi) && dspFrame.midi > 0
        ? dspFrame.midi
        : hzToMidi(dspFrame.f0)
      : 0;

    let cents = 0;
    let targetMidiShifted = null;
    const hasScoredTarget = Boolean(mode === 'notes' && targetNote && targetNote.type !== 'freestyle');

    if (voiced && hasScoredTarget) {
      targetMidiShifted = computeShiftedTargetMidi(targetNote.midi, octaveShift);
      cents = computeCentsDiff(sungMidi, targetNote.midi, octaveShift);
      this.lastCents = cents;
      this.lastTargetMidiShifted = targetMidiShifted;

      this.scoredSamples += 1;
      const absCents = Math.abs(cents);
      if (absCents <= 35) {
        this.hitSamples += 1;
        this.lastIntonationState = 'hit';
      } else if (absCents <= 65) {
        this.closeSamples += 1;
        this.lastIntonationState = 'close';
      } else {
        this.missSamples += 1;
        this.lastIntonationState = 'miss';
      }
    } else if (voiced && mode === 'lyrics') {
      // Melodie- & Text-Modus: Einrasten auf den nächsten sauberen Halbton
      const nearestMidi = Math.round(sungMidi);
      targetMidiShifted = nearestMidi;
      cents = (sungMidi - nearestMidi) * 100;
      this.lastCents = cents;
      this.lastTargetMidiShifted = nearestMidi;

      this.scoredSamples += 1;
      const absCents = Math.abs(cents);
      if (absCents <= 22) {
        this.hitSamples += 1;
        this.lastIntonationState = 'hit';
      } else if (absCents <= 38) {
        this.closeSamples += 1;
        this.lastIntonationState = 'close';
      } else {
        this.missSamples += 1;
        this.lastIntonationState = 'miss';
      }
    } else {
      this.lastIntonationState = 'neutral';
      this.lastCents = 0;
      this.lastTargetMidiShifted = null;
    }

    // Phrasen-Enden: Werte sammeln während Stimme aktiv, Auswertung ausschließlich bei Verstummen
    if (voiced) {
      this.lastVoicedMs = nowMs;
      this.phraseEvaluatedForSilence = false;
      this.phraseFrames.push({
        nowMs,
        dbfs: dspFrame.dbfs,
        cents: hasScoredTarget ? cents : null,
        midi: sungMidi
      });
      const phraseCutoff = nowMs - 1400;
      while (this.phraseFrames.length && this.phraseFrames[0].nowMs < phraseCutoff) {
        this.phraseFrames.shift();
      }
    } else {
      this.evaluateEndedPhrase(nowMs);
    }

    // Tolerante Hauchigkeits-Erkennung für Smartphone-Mikrofone (>= 900 ms durchgehend + klares Signal)
    let isSustainedBreathy = false;
    if (voiced) {
      const clearVoice = (dspFrame.confidence ?? 1) >= 0.8 && dspFrame.dbfs >= BREATHY_MIN_DBFS;
      const extremelyLowHnr =
        Number.isFinite(dspFrame.hnr) && dspFrame.hnr > -5 && dspFrame.hnr < HNR_BREATHY_MAX_DB;

      if (clearVoice && extremelyLowHnr) {
        if (this.breathyStartMs === null) {
          this.breathyStartMs = nowMs;
        }
        this.lastBreathyVoicedMs = nowMs;
        isSustainedBreathy = nowMs - this.breathyStartMs >= BREATHY_MIN_DURATION_MS;
      } else {
        this.breathyStartMs = null;
        this.lastBreathyVoicedMs = null;
      }
    } else if (this.breathyStartMs !== null && this.lastBreathyVoicedMs !== null) {
      if (nowMs - this.lastBreathyVoicedMs > 80) {
        this.breathyStartMs = null;
        this.lastBreathyVoicedMs = null;
      }
    }

    // Rollendes Zeitfenster (~280 ms) für robuste Regel-Auswertung ohne Zappeln
    if (voiced) {
      this.voicedSamples += 1;
      const isStrain =
        dspFrame.strainRisk >= 0.6 ||
        (sungMidi >= passaggioMidi - 1 && dspFrame.register === 'Brust' && dspFrame.dbfs > -19);

      if (isStrain) this.strainVoicedSamples += 1;
      if (isSustainedBreathy) this.breathyVoicedSamples += 1;

      const bodySamples = this.phraseFrames.filter((f) => f.nowMs <= nowMs - 300);
      const refBodyDb =
        bodySamples.length >= 3 ? median(bodySamples.map((f) => f.dbfs)) : dspFrame.dbfs;
      const isFadingOut = refBodyDb - dspFrame.dbfs >= 6;

      this.rollingFrames.push({
        nowMs,
        cents: hasScoredTarget && !isFadingOut ? cents : null,
        isStrain,
        isBreathy: isSustainedBreathy
      });
    }

    const windowCutoff = nowMs - 280;
    while (this.rollingFrames.length && this.rollingFrames[0].nowMs < windowCutoff) {
      this.rollingFrames.shift();
    }

    const spanMs =
      this.rollingFrames.length >= 2
        ? this.rollingFrames[this.rollingFrames.length - 1].nowMs - this.rollingFrames[0].nowMs
        : 0;
    const hasSustainedEvidence = this.rollingFrames.length >= 6 && spanMs >= 160;

    let candidate = null;

    if (hasSustainedEvidence) {
      const strainCount = this.rollingFrames.filter((f) => f.isStrain).length;
      const breathyCount = this.rollingFrames.filter((f) => f.isBreathy).length;
      const validCents = this.rollingFrames.map((f) => f.cents).filter((c) => c !== null);

      if (strainCount / this.rollingFrames.length >= 0.6) {
        candidate = COACH_TIPS.strain_high;
        this.logIssueEvent('strain_high', nowMs);
      } else if (breathyCount / this.rollingFrames.length >= 0.6) {
        candidate = COACH_TIPS.breathy;
        this.logIssueEvent('breathy', nowMs);
      } else if (nowMs <= this.phraseDropUntilMs) {
        candidate = COACH_TIPS.phrase_drop;
      } else if (hasScoredTarget && validCents.length >= 6) {
        const medCents = median(validCents);
        if (medCents < -25 && medCents > -220) {
          candidate = COACH_TIPS.pitch_flat;
          this.logIssueEvent('pitch_flat', nowMs);
        } else if (medCents > 25 && medCents < 220) {
          candidate = COACH_TIPS.pitch_sharp;
          this.logIssueEvent('pitch_sharp', nowMs);
        } else if (Math.abs(medCents) <= 25) {
          candidate = COACH_TIPS.on_target;
        }
      } else {
        candidate = COACH_TIPS.on_target;
      }
    } else if (nowMs <= this.phraseDropUntilMs) {
      candidate = COACH_TIPS.phrase_drop;
    }

    // Strenge Mindest-Anzeigedauer von 2,5 Sekunden gegen Flackern beim Singen
    let changed = false;
    if (candidate) {
      if (this.activeTip.id === 'waiting' || this.activeTipSinceMs === null) {
        this.activeTip = candidate;
        this.activeTipSinceMs = nowMs;
        changed = true;
      } else if (
        candidate.id !== this.activeTip.id &&
        nowMs - this.activeTipSinceMs >= MIN_DISPLAY_MS
      ) {
        this.activeTip = candidate;
        this.activeTipSinceMs = nowMs;
        changed = true;
      }
    }

    return {
      ...this.activeTip,
      changed,
      cents: this.lastCents,
      intonationState: this.lastIntonationState,
      targetMidiShifted: this.lastTargetMidiShifted
    };
  }

  getSummary() {
    const finalCheckMs = this.lastVoicedMs !== null ? this.lastVoicedMs + 120 : Date.now();
    this.evaluateEndedPhrase(finalCheckMs);

    const intonationPct =
      this.scoredSamples > 0
        ? Math.round(((this.hitSamples + 0.5 * this.closeSamples) / this.scoredSamples) * 100)
        : 0;

    let stabilityPct = 0;
    if (this.phraseTotal > 0) {
      stabilityPct = Math.round((this.phraseStable / this.phraseTotal) * 100);
    } else if (this.voicedSamples > 0) {
      const breathyRatio = this.breathyVoicedSamples / this.voicedSamples;
      const strainRatio = this.strainVoicedSamples / this.voicedSamples;
      stabilityPct = Math.round(Math.max(0, Math.min(100, 100 - breathyRatio * 55 - strainRatio * 45)));
    }

    const overallScore = Math.max(
      0,
      Math.min(100, Math.round(0.7 * intonationPct + 0.3 * stabilityPct))
    );

    const ruleOrder = ['strain_high', 'breathy', 'phrase_drop', 'pitch_flat', 'pitch_sharp'];
    const sortedWeaknesses = ruleOrder
      .map((id) => ({ id, count: this.issueCounts[id] }))
      .filter((item) => item.count > 0)
      .sort((a, b) => b.count - a.count || COACH_TIPS[a.id].priority - COACH_TIPS[b.id].priority)
      .slice(0, 3)
      .map((item) => {
        const def = COACH_TIPS[item.id];
        return {
          id: def.id,
          title: def.title,
          tip: def.text,
          exercise: def.exercise,
          count: item.count
        };
      });

    const fallbacks = [
      {
        id: 'keep_breath',
        title: 'Entspannte Bauchatmung',
        tip: 'Deine Basis stimmt – atme vor neuen Zeilen tief in die Flanken statt in die Schultern.',
        exercise: 'Übung: Vor dem Refrain kurz geräuschlos durch die Nase einatmen.',
        count: 0
      },
      {
        id: 'keep_mix',
        title: 'Geschmeidiger Registerwechsel',
        tip: 'Halte die Stimme in der Übergangszone leicht und flexibel.',
        exercise: 'Übung: Gleite auf „Ng“ (wie in „Sing“) langsam von tief nach hoch.',
        count: 0
      },
      {
        id: 'keep_flow',
        title: 'Klang im Fluss halten',
        tip: 'Verbinde Silben weich miteinander, ohne jeden Konsonanten abzuhacken.',
        exercise: 'Übung: Eine Strophe einmal nur auf den Vokalen („a-e-i-o-u“) mitsummen.',
        count: 0
      }
    ];

    const topTips = [...sortedWeaknesses];
    for (const fb of fallbacks) {
      if (topTips.length >= 3) break;
      topTips.push(fb);
    }

    return {
      overallScore,
      intonationPct,
      stabilityPct,
      scoredSamples: this.scoredSamples,
      topTips
    };
  }
}
