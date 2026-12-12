# GEMINI.md – Verbindliche Projektregeln (StimmCoach PWA)

## 1. Git-Workflow & PWA-Update-Pflicht (bei JEDER Änderung)
- **Auto-Commit & Push:** Führe nach jeder abgeschlossenen Code-Änderung automatisch `git add .`, `git commit -m "<prägnante Beschreibung>"` und `git push origin main` aus, damit GitHub Pages sofort aktualisiert wird.
- **Service-Worker-Version hochzählen:** Erhöhe vor JEDEM Commit zwingend die Versionsnummer in `sw.js` (z. B. `vocal-coach-cache-v2` → `vocal-coach-cache-v3`).
- **Sofortige Aktivierung:** `sw.js` muss im `install`-Event `self.skipWaiting()` und im `activate`-Event `self.clients.claim()` ausführen, damit die auf dem Smartphone installierte PWA Updates beim nächsten Öffnen sofort lädt.

## 2. Strikte Speicher- & Cache-Isolation (Geteilte GitHub-Pages-Origin)
Unter `walter-schalter.github.io` läuft bereits eine weitere produktive PWA (`IRONLOG`). Um Datenverlust oder Cache-Kollisionen auf derselben Origin komplett auszuschließen, gilt ausnahmslos:
- **IndexedDB:** Verwende ausschließlich den Datenbanknamen `vocal-coach-db`.
- **localStorage:** Verwende ausschließlich Keys mit dem Präfix `vc_` (z. B. `vc_profile`, `vc_settings`).
- **Service Worker Scope:** Registriere `sw.js` zwingend mit `{ scope: './' }`.
- **Service Worker Cache-Cleanup:** Alle Caches müssen mit `vocal-coach-cache-` beginnen. Im `activate`-Event dürfen ausschließlich Caches gelöscht werden, für die `key.startsWith('vocal-coach-cache-') && key !== CACHE_NAME` gilt. Lösche niemals pauschal alle Caches!

## 3. GitHub Pages Subfolder- & WebAPK-Regeln
- **Nur relative Pfade (`./`):** Verwende in `index.html`, `manifest.json`, `sw.js` und bei `audioWorklet.addModule('./dsp-worklet.js')` strikt relative Pfade (`./`). Verwende niemals führende Schrägstriche (`/`), da die App in einem Unterordner gehostet wird.
- **WebAPK-Status erhalten:** `manifest.json` muss `display: "standalone"`, `start_url: "./"`, `scope: "./"` sowie gültige PNG-Icons (`./icons/icon-192.png`, `./icons/icon-512.png`) behalten, damit Android die App ohne Browser-Adressleiste ausführt.

## 4. Audio-DSP & Gesangsanalyse-Logik
- **Mobile AudioContext:** Rufe im Click-Handler des Start-/Mess-Buttons zwingend `await audioContext.resume()` vor `navigator.mediaDevices.getUserMedia()` auf.
- **Oktav-Konsistenz:** Ein aktiver Oktav-Shift (`-12`, `0`, `+12` Halbtöne) muss immer identisch auf die Y-Position der Ziel-Notenbalken UND auf die Cent-Abweichungsberechnung angewendet werden.
- **Anti-Oktavsprung-Glättung:** Behalte im `dsp-worklet.js` den Median-Filter und das Kontinuitäts-Tracking bei, damit die Pitch-Kurve nicht zwischen Grundton (`f0`) und erstem Oberton (`2*f0`) springt.
- **Realistische Smartphone-Schwellenwerte:** Halte die Trigger für Coach-Hinweise („Zu hauchig“, „Ton sackt am Ende ab“) stabil und träge genug (Mindest-Anzeigedauer ≥ 2,5 s), damit während des Singens kein unruhiges Flackern entsteht.

## 5. UX, Design & Architektur
- **Sprache:** 100 % Deutsch in leicht verständlicher Alltagssprache. Coach-Hinweise müssen konkrete körperliche Umsetzungs-Tipps enthalten (z. B. Atemstütze, Stimmlippenschluss, Kopfstimmen-Fokus), nicht nur „höher/tiefer“.
- **OLED Dark Mode & Daumen-Zone:** Hintergrund durchgehend `#000000`, Karten `#0E0E0E`, Rahmen `#1F1F1F`. Alle primären Bedienelemente (Start/Stopp, Oktav-Shift, Navigation) bleiben ergonomisch im unteren Bildschirm-Drittel für Einhandbedienung im Hochformat. Kein unnötiger UI-Ballast.
- **Modulare Struktur:** Halte die Trennung in kleine, spezialisierte Module (`index.html`, `styles.css`, `db.js`, `dsp-worklet.js`, `ultrastar-parser.js`, `lrc-parser.js`, `sync-engine.js`, `coach-rules.js`, `app.js`, `manifest.json`, `sw.js`) bei; baue keine unübersichtlichen Monolith-Dateien.
