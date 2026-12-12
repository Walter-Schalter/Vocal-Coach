# GEMINI.md – Verbindliche Projektregeln (StimmCoach PWA – Weg 1)

## 1. Git-Workflow & PWA-Update-Pflicht (bei JEDER Änderung)
- **Auto-Commit & Push:** Führe nach jeder abgeschlossenen Code-Änderung automatisch `git add .`, `git commit -m "<prägnante Beschreibung>"` und `git push origin main` aus, damit GitHub Pages sofort aktualisiert wird.
- **Service-Worker-Version hochzählen:** Erhöhe vor JEDEM Commit zwingend die Versionsnummer in `sw.js` (z. B. `vocal-coach-cache-v4` → `vocal-coach-cache-v5`).
- **Sofortige Aktivierung:** `sw.js` muss im `install`-Event `self.skipWaiting()` und im `activate`-Event `self.clients.claim()` ausführen, damit die auf dem Smartphone installierte PWA Updates beim nächsten Öffnen sofort lädt.

## 2. Strikte Speicher- & Cache-Isolation (Geteilte GitHub-Pages-Origin)
Unter `walter-schalter.github.io` läuft bereits eine weitere produktive PWA (`IRONLOG`). Um Datenverlust oder Cache-Kollisionen auf derselben Origin komplett auszuschließen, gilt ausnahmslos:
- **IndexedDB:** Verwende ausschließlich den Datenbanknamen `vocal-coach-db`.
- **localStorage:** Verwende ausschließlich Keys mit dem Präfix `vc_` (z. B. `vc_gemini_api_key`, `vc_gemini_model`, `vc_spotify_client_id`, `vc_spotify_tokens`, `vc_spotify_offset_ms`, `vc_last_song_id`).
- **Service Worker Scope:** Registriere `sw.js` zwingend mit `{ scope: './' }`.
- **Service Worker Cache-Cleanup:** Alle Caches müssen mit `vocal-coach-cache-` beginnen. Im `activate`-Event dürfen ausschließlich Caches gelöscht werden, für die `key.startsWith('vocal-coach-cache-') && key !== CACHE_NAME` gilt. Lösche niemals pauschal alle Caches!

## 3. GitHub Pages Subfolder- & WebAPK-Regeln
- **Nur relative Pfade (`./`):** Verwende in `index.html`, `manifest.json`, `sw.js` und bei `audioWorklet.addModule('./dsp-worklet.js')` strikt relative Pfade (`./`). Verwende niemals führende Schrägstriche (`/`), da die App in einem Unterordner gehostet wird.
- **WebAPK-Status erhalten:** `manifest.json` muss `display: "standalone"`, `start_url: "./"`, `scope: "./"` sowie gültige PNG-Icons (`./icons/icon-192.png`, `./icons/icon-512.png`) behalten, damit Android die App ohne Browser-Adressleiste ausführt.

## 4. Audio-DSP, Analyse-Logik, Spotify-Sync & KI-Coaching
- **Mobile AudioContext:** Rufe im Click-Handler des Start-/Mess-Buttons zwingend `await audioContext.resume()` vor `navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: false, autoGainControl: false } })` auf.
- **Nur verlässliche DSP-Signale:** `dsp-worklet.js` misst ausschließlich Grundfrequenz (`f0` im Bereich 75–1100 Hz), nächste Note & Cent-Abweichung sowie Lautstärke (`rms`/`dBFS`) via YIN + 5-Frame-Median-Filter in MIDI-Halbtönen (nur gültige Werte) + 25-ms-Konsonanten-Onset-Filter + Spike-Rejector (±7 Halbtöne, 2-Frame-Bestätigung) + Kontinuitäts-Tracking. Keine Fake-Zieltöne, kein blinder Pitch-Auto-Sync, keine unzuverlässigen FFT-(`H1–H2`) oder HNR-Klangfarben-Heuristiken.
- **Echte Ziel-Balken (`playlist.json`), 1-Tap-Sync & Spotify PKCE:** Songs mit `[startSec, endSec, midi]`-`notes` (importiert via `playlist.json`, Duplikatsvermeidung über `spotifyId`) nutzen konsistente Oktav-Anpassung (`-12`/`0`/`+12`, unkalibriert Bariton-Standard `A2–G4` / `C3–F4`), EMA-Glättung (`alpha = 0.20`) in MIDI-Halbtönen, stabile Y-Achse (10.–90. Perzentil, Lerp `0.04`), realistische Toleranzen (`<= 35 ct` grün, `<= 70 ct` gelb, `> 70 ct` rot) und ein 60-FPS-Ziel-Balken-Raster (`1,5 s` zurück / `4,5 s` Vorschau). Synchronisierte LRCLIB-Lyrics ohne Spotify starten niemals blind, sondern erst per Antippen (**1-Tap-Sync**) bzw. manuellen Timer. `spotify-sync.js` verbindet rein clientseitig per OAuth 2.0 PKCE (`user-read-currently-playing user-read-playback-state`), pollt ausschließlich aktiv im Tab „Singen“ alle `4500 ms` inkl. HTTP-`429` `Retry-After`-Pause, `> 600 ms`-Sprungerkennung und Bluetooth-Offset (`-1500..+1500 ms`).
- **Echtes KI-Audio-Coaching:** Die Auswertung der aufgenommenen Trockenspur erfolgt nach dem Take über `ai-coach.js` per Gemini REST API (`POST https://generativelanguage.googleapis.com/v1beta/models/${modelId}:generateContent?key=${apiKey}`). Der persönliche API-Key wird ausschließlich lokal unter `vc_gemini_api_key` gespeichert und niemals in den Quellcode geschrieben.

## 5. UX, Design & Architektur
- **Sprache:** 100 % Deutsch in leicht verständlicher Alltagssprache. Feedbacks und Coaching-Übungen geben konkrete körperliche Tipps (z. B. Atemstütze, Stimmlippenschluss, Lockerheit), ohne Fachchinesisch.
- **OLED Dark Mode & Daumen-Zone:** Hintergrund durchgehend `#000000`, Karten `#0E0E0E`, Rahmen `#1F1F1F`. Alle primären Bedienelemente (Aufnahme Start/Stopp, Oktav-Shift, 1-Tap-Sync-Steuerung, Import/Suche, Navigation) liegen ergonomisch im unteren Bildschirm-Drittel für Einhandbedienung im Hochformat. Kein unnötiger UI-Ballast.
- **Modulare Struktur:** Halte die schlanke Trennung in spezialisierte Module (`index.html`, `styles.css`, `db.js`, `dsp-worklet.js`, `spotify-sync.js`, `ai-coach.js`, `app.js`, `manifest.json`, `sw.js`, `GEMINI.md`) bei.
