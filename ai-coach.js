/* Echtes KI-Audio-Coaching über die Gemini REST API (Client-seitig, API-Key nur in vc_gemini_api_key) */

export const LS_GEMINI_KEY = 'vc_gemini_api_key';
export const LS_GEMINI_MODEL = 'vc_gemini_model';
export const LS_GEMINI_CUSTOM_MODEL = 'vc_gemini_custom_model';

export const DEFAULT_MODEL = 'gemini-3.8-flash';

export const MODEL_PRESETS = [
  { id: 'gemini-3.8-flash', label: 'gemini-3.8-flash (Standard)' },
  { id: 'gemini-3.5-flash-lite', label: 'gemini-3.5-flash-lite (Schnell & sparsam)' },
  { id: 'gemini-2.5-flash', label: 'gemini-2.5-flash (Stabiler Fallback)' },
  { id: 'custom', label: 'Eigenes Modell eingeben…' }
];

const MAX_INLINE_AUDIO_BYTES = 18 * 1024 * 1024;

function lsGet(key) {
  try {
    return typeof localStorage !== 'undefined' ? localStorage.getItem(key) : null;
  } catch {
    return null;
  }
}

function lsSet(key, val) {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(key, val);
    }
  } catch {
    // Ignorieren, falls localStorage gesperrt ist
  }
}

export function getGeminiSettings() {
  const apiKey = (lsGet(LS_GEMINI_KEY) || '').trim();
  const savedModel = (lsGet(LS_GEMINI_MODEL) || '').trim();
  const customModel = (lsGet(LS_GEMINI_CUSTOM_MODEL) || '').trim();
  const knownIds = new Set(MODEL_PRESETS.map((m) => m.id));
  const model = knownIds.has(savedModel) ? savedModel : DEFAULT_MODEL;
  return { apiKey, model, customModel };
}

export function saveGeminiSettings({ apiKey, model, customModel }) {
  const cleanKey = (apiKey || '').trim();
  const cleanCustom = (customModel || '').trim();
  const knownIds = new Set(MODEL_PRESETS.map((m) => m.id));
  const cleanModel = knownIds.has(model) ? model : DEFAULT_MODEL;

  lsSet(LS_GEMINI_KEY, cleanKey);
  lsSet(LS_GEMINI_MODEL, cleanModel);
  lsSet(LS_GEMINI_CUSTOM_MODEL, cleanCustom);

  return getGeminiSettings();
}

export function resolveModelId(settings) {
  const s = settings || getGeminiSettings();
  if (s.model === 'custom') {
    return (s.customModel || '').trim() || DEFAULT_MODEL;
  }
  return (s.model || '').trim() || DEFAULT_MODEL;
}

export function normalizeAudioMimeType(mimeType) {
  const base = String(mimeType || '').split(';')[0].trim().toLowerCase();
  if (
    base === 'audio/webm' ||
    base === 'audio/mp4' ||
    base === 'audio/mpeg' ||
    base === 'audio/ogg' ||
    base === 'audio/wav' ||
    base === 'audio/aac'
  ) {
    return base;
  }
  return 'audio/webm';
}

export async function blobToBase64(blob) {
  if (!blob) {
    throw new Error('Keine Audio-Aufnahme vorhanden.');
  }

  if (typeof FileReader !== 'undefined') {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const result = String(reader.result || '');
        const commaIdx = result.indexOf(',');
        resolve(commaIdx >= 0 ? result.slice(commaIdx + 1) : result);
      };
      reader.onerror = () => reject(new Error('Audiodatei konnte nicht kodiert werden.'));
      reader.readAsDataURL(blob);
    });
  }

  // Fallback für Node.js / Tests ohne FileReader
  const buf = new Uint8Array(await blob.arrayBuffer());
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(buf).toString('base64');
  }
  let bin = '';
  for (let i = 0; i < buf.length; i += 1) {
    bin += String.fromCharCode(buf[i]);
  }
  return btoa(bin);
}

export function buildCoachPrompts({ songTitle, songArtist, voiceProfile, stats }) {
  const systemInstruction = `Du bist ein erfahrener, ehrlicher und praxisnaher Gesangslehrer.
Du hörst dir eine trockene, unbegleitete Smartphone-Mikrofonaufnahme eines Sängers/einer Sängerin an.
Bewerte die echte Audioaufnahme kritisch, fair und konkret in leicht verständlicher deutscher Alltagssprache (kein unnötiges Fachchinesisch).
Gib immer konkrete körperliche Anweisungen (z. B. Bauchatmung, lockere Kieferhaltung, Stimmlippenschluss ohne Luftverlust, weniger Halsdruck in der Höhe).
Halte dich exakt an das geforderte JSON-Schema mit diesen 4 Bereichen:
1. strengths: Was gut saß (konkrete Stellen/Stärken aus der Aufnahme)
2. improvements: Größte Baustellen (Intonation, Atemstütze, Stimmlippenschluss/Hauchigkeit/Rauchigkeit, Pressen in der Höhe, Phrasenenden)
3. nextExercise: Genau 1 konkrete, sofort umsetzbare körperliche Übung für den nächsten Take
4. score: Ehrlicher Gesamt-Score von 0 bis 100 Punkten (Ganzzahl)`;

  const songInfo = songTitle
    ? `Gesungener Song: „${songTitle}“${songArtist ? ` von ${songArtist}` : ''}.`
    : 'Modus: Freies Singen ohne Song-Vorgabe.';

  const profileInfo = voiceProfile
    ? `Kalibriertes Stimmprofil: tiefer Grundton ${voiceProfile.lowNote || '–'}, Übergangszone (Passaggio) ${voiceProfile.passaggioNote || '–'}, leichter hoher Ton ${voiceProfile.highNote || '–'}.`
    : 'Stimmprofil: noch nicht kalibriert.';

  const statsInfo = stats
    ? `Gemessene Take-Daten: Dauer ${Math.round(stats.durationSec || 0)} s, Ton-Stabilität ${stats.stabilityPct ?? 0} %, Tonumfang dieses Takes ${stats.rangeText || '–'}, abgesackte Phrasenenden (letzter Ton um 25–80 ct gefallen): ${stats.saggingPhrases ?? 0}.`
    : '';

  const userPrompt = `${songInfo}
${profileInfo}
${statsInfo}

Analysiere die angehängte Gesangsaufnahme direkt anhand des Klangs (Tonführung, Atemstütze, Stimmsitz/Hauchigkeit, Spannung in der Höhe, Enden der Phrasen) und gib dein strukturiertes Coaching auf Deutsch zurück.`;

  return { systemInstruction, userPrompt };
}

export function parseCoachResponse(rawText) {
  const text = String(rawText || '').trim();
  if (!text) {
    throw new Error('Die KI-Antwort war leer.');
  }

  let cleaned = text;
  const fenced = /```(?:json)?\s*([\s\S]*?)\s*```/i.exec(cleaned);
  if (fenced) {
    cleaned = fenced[1].trim();
  }

  try {
    const data = JSON.parse(cleaned);
    const strengths = Array.isArray(data.strengths)
      ? data.strengths.map((s) => String(s).trim()).filter(Boolean)
      : [];
    const improvements = Array.isArray(data.improvements)
      ? data.improvements.map((s) => String(s).trim()).filter(Boolean)
      : [];
    const nextExercise = String(data.nextExercise || '').trim();
    const parsedScore = Number.parseInt(data.score, 10);
    const score = Number.isFinite(parsedScore) ? Math.max(0, Math.min(100, parsedScore)) : 70;
    const summary = String(data.summary || '').trim();

    if (strengths.length || improvements.length || nextExercise) {
      return {
        score,
        summary,
        strengths: strengths.length ? strengths : ['Solider Ansatz in deiner bequemen Stimmlage.'],
        improvements: improvements.length
          ? improvements
          : ['Phrasen bis zum letzten Vokal ruhig auf dem Atem tragen.'],
        nextExercise:
          nextExercise ||
          'Atme vor jeder Zeile geräuschlos tief in die Flanken und halte den letzten Ton gefühlt eine halbe Sekunde länger.'
      };
    }
  } catch {
    // JSON-Parse fehlgeschlagen -> strukturierten Text-Fallback nutzen
  }

  const scoreMatch = /(\d{1,3})\s*(?:\/\s*100|Punkte|%)/i.exec(text);
  const fallbackScore = scoreMatch
    ? Math.max(0, Math.min(100, Number.parseInt(scoreMatch[1], 10)))
    : 70;

  return {
    score: fallbackScore,
    summary: text.slice(0, 220),
    strengths: ['Auswertung als Fließtext erhalten – siehe Zusammenfassung.'],
    improvements: [text],
    nextExercise:
      'Singe die schwierigste Zeile einmal ganz leise auf „Wu“ mit lockerem Unterkiefer durch.'
  };
}

export async function requestAiVocalCoaching({
  audioBlob,
  songTitle,
  songArtist,
  voiceProfile,
  stats,
  apiKey,
  modelId,
  fetchImpl = fetch
}) {
  const key = (apiKey || '').trim();
  if (!key) {
    throw new Error('Bitte hinterlege zuerst deinen Gemini API-Key im Tab „Profil & KI“.');
  }
  if (!audioBlob || audioBlob.size === 0) {
    throw new Error('Keine gültige Gesangsaufnahme für die KI-Analyse vorhanden.');
  }
  if (audioBlob.size > MAX_INLINE_AUDIO_BYTES) {
    throw new Error(
      'Die Aufnahme ist größer als 18 MB. Bitte nimm einen kürzeren Abschnitt (bis ca. 3–4 Minuten) auf.'
    );
  }

  const targetModel = (modelId || DEFAULT_MODEL).trim();
  const base64Audio = await blobToBase64(audioBlob);
  const mimeType = normalizeAudioMimeType(audioBlob.type);
  const { systemInstruction, userPrompt } = buildCoachPrompts({
    songTitle,
    songArtist,
    voiceProfile,
    stats
  });

  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    targetModel
  )}:generateContent?key=${encodeURIComponent(key)}`;

  const payload = {
    systemInstruction: {
      parts: [{ text: systemInstruction }]
    },
    contents: [
      {
        role: 'user',
        parts: [
          {
            inlineData: {
              mimeType,
              data: base64Audio
            }
          },
          {
            text: userPrompt
          }
        ]
      }
    ],
    generationConfig: {
      temperature: 0.4,
      responseMimeType: 'application/json',
      responseSchema: {
        type: 'OBJECT',
        properties: {
          score: { type: 'INTEGER' },
          summary: { type: 'STRING' },
          strengths: {
            type: 'ARRAY',
            items: { type: 'STRING' }
          },
          improvements: {
            type: 'ARRAY',
            items: { type: 'STRING' }
          },
          nextExercise: { type: 'STRING' }
        },
        required: ['score', 'summary', 'strengths', 'improvements', 'nextExercise']
      }
    }
  };

  let response;
  try {
    response = await fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(payload)
    });
  } catch {
    throw new Error(
      'Verbindung zur Gemini API fehlgeschlagen. Bitte prüfe deine Internetverbindung.'
    );
  }

  if (!response.ok) {
    let apiErrMsg = '';
    try {
      const errJson = await response.json();
      apiErrMsg = errJson?.error?.message || '';
    } catch {
      apiErrMsg = '';
    }

    if (response.status === 400 || response.status === 401 || response.status === 403) {
      throw new Error(
        `API-Key oder Anfrage ungültig (${response.status}). Prüfe deinen Gemini API-Key in „Profil & KI“.${apiErrMsg ? ` (${apiErrMsg})` : ''}`
      );
    }
    if (response.status === 404) {
      throw new Error(
        `Modell „${targetModel}“ wurde bei Gemini nicht gefunden (404). Wähle in „Profil & KI“ ein anderes Modell.`
      );
    }
    if (response.status === 429) {
      throw new Error(
        'Gemini-Limit kurzzeitig erreicht (429). Bitte warte ein paar Sekunden oder nutze „gemini-3.5-flash-lite“.'
      );
    }
    throw new Error(`Gemini API Fehler (HTTP ${response.status})${apiErrMsg ? `: ${apiErrMsg}` : ''}`);
  }

  const data = await response.json();
  const rawText =
    data?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('') || '';
  if (!rawText.trim()) {
    throw new Error('Gemini hat keine Coaching-Antwort zurückgegeben.');
  }

  const parsed = parseCoachResponse(rawText);
  return {
    ...parsed,
    modelId: targetModel,
    analyzedAt: Date.now()
  };
}
