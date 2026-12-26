# node-red-contrib-dwd-weatherwarnings

Node-RED-Node für offizielle DWD-Wetterwarnungen (CAP).
[English](README.md) | Deutsch

## Installation

Node.js >=18, Node-RED >=3. Installation über den Palette Manager oder im
Node-RED-Benutzerverzeichnis:

```sh
npm install node-red-contrib-dwd-weatherwarnings
```

**Update auf 1.4.0:** Bestehende Warnungs-Flows können weiterhin Ausgang 1 nutzen.
Für die Überwachung der Datenverfügbarkeit steht der neue zweite Ausgang zur Verfügung.
Vor dem Update produktiver Flows bitte die folgenden Migrationshinweise beachten.

## Konfiguration

- Eine neunstellige Warncell-ID pro Node. Leer = bundesweit, sofern kein Namensfilter aktiv ist.
  [Offizielle Warncell-IDs](https://www.dwd.de/DE/leistungen/opendata/help/warnungen/cap_warncellids_csv.html).
- Optionaler Namensabgleich: vollständige, exakte Gebietsnamen, kommasepariert,
  z. B. `Stadt Bedburg`, `Düsseldorf-Mitte/West`; ID ODER Name.
- Nur aktive & zukünftige Warnungen: abgelaufene Warnungen werden verworfen. CAP-Warnungen
  ohne Ablaufzeitpunkt bleiben erhalten, solange sie im aktuellen gültigen STATUS-Bestand
  enthalten sind (`end: null`). Ungültige angegebene Ablaufzeiten gelten als Datenfehler.
- Stale erlauben: letzten gültigen Stand bei Ausfall am zweiten Ausgang bereitstellen.
- Auto-Refresh in Sekunden (0 = aus). Empfehlung 120–300 Sekunden.
- Abruf beim Deploy, Diagnose-Logs.

Eingehende Nachrichten lösen eine Aktualisierung aus. Optionale Overrides:
`msg.warncell` (auch `warncells`, `warncellId`), `msg.areaNameMatch`,
`msg.extraAreaNames`, `msg.activeOnly` (auch `onlyActive`),
`msg.staleAllow` (auch `allowStale`), `msg.lang` (de/en) und
`msg.forceRefresh` (true überspringt den Cache; bereits laufende Abfragen werden geteilt).
Andere Nachrichtenfelder wie topic und _msgid bleiben erhalten.

## Ausgänge und Migration von 1.3.x

**Ausgang 1 – gültige Wetterwarnungen:** bisherige erfolgreiche Ausgabestruktur bleibt:
`msg.payload.region` (name, id, lastUpdate, warningCount), `msg.payload.warnings`,
`msg.alerts` (normalisierte CAP-Daten), `msg._meta`.
Eine bestätigte leere Warnliste hat `payload.noWarnings === true`.
Warnungen enthalten die bisherigen Felder (unter anderem name, type, level,
headline, description, instruction, start/end, parameters, color, identifier,
dataset, filterWarncellId) sowie zusätzliche CAP-Metadaten.

**Ausgang 2 – Datenstatus / Diagnose:** alle Zustände.

| _meta.state | _meta.valid | Ausgang 1 | Ausgang 2 |
|---|---|---|---|
| OK | true | bestätigte Entwarnung | gültige Daten |
| WARNING | true | gültige Warnungen | gültige Daten |
| STALE | false | keine Nachricht | letzter gültiger Stand, wenn erlaubt |
| ERROR | false | keine Nachricht | kein verlässlicher vollständiger Stand |

**Eine leere Liste am zweiten Ausgang ist keine Entwarnung.**
Für Warnungen/Entwarnungen in Home Assistant Ausgang 1 verwenden bzw. am
zweiten Ausgang zwingend `_meta.valid === true` prüfen.
Bei Fehlern ist `payload.noWarnings` null; ohne verfügbaren Cache sind
`_meta.total` und `payload.region.warningCount` null.
STALE zeigt den zuletzt erfolgreichen Beobachtungsstand (ggf. inzwischen abgelaufene Warnungen).
Ein alter Cache mit null Warnungen bestätigt keine aktuelle Entwarnung.

`_meta.fetchedAt` bleibt beim Cache unverändert. `lastSuccessAt`, `attemptedAt`,
`checkedAt`, `ageSeconds` sowie `datasets` (Erfolg, Quellenzeit, Fehler, Fallback)
erlauben die Überwachung. `snapshotDatasets` beschreibt die verwendete Momentaufnahme.
`partialAlerts` enthält bei Teilausfall positive Beobachtungen aus erfolgreich
gelesenen Datensätzen. Diese zeigen keine vollständige Warnlage.

Bestehende Verbindungen an Ausgang 1 bleiben kompatibel für gültige Daten.
**Bei Ausfällen bleibt dieser Ausgang bewusst stumm.** Statusüberwachung
separat an Ausgang 2 anschließen. Alte Teilstring-Namensfilter durch exakte Namen
oder Warncell-IDs ersetzen. Cache nur im Arbeitsspeicher, nicht über Neustarts hinweg.

## Technische Datenquelle

Beide DWD CAP STATUS-Produkte (COMMUNEUNION und DISTRICT) werden gemeinsam parallel
abgerufen und für 60 Sekunden im Runtime-Cache gehalten. Fehler-Caching: 15 Sekunden.
Gleichzeitige Abrufe teilen sich eine Anfrage pro Datensatz. Timeout 10 Sekunden,
eine Wiederholung bei temporären Fehlern. LATEST wird anhand Last-Modified auf
Aktualität geprüft; bei fehlendem/veraltetem Zeitstempel oder HTTP 404 wird die
neueste datierte STATUS-Datei gesucht. Maximales Quellenalter: 30 Minuten.
Wenn einer der beiden Datensätze nicht vollständig gültig ist, wird keine
Entwarnung ausgegeben. Ein vollständig erfolgreicher leerer Stand ersetzt hingegen
den alten Stand. Nur Actual/Public Alert und Update werden verarbeitet; Referenzen,
Cancel und AllClear werden defensiv berücksichtigt. Dubletten anhand Sender/Identifier
werden entfernt.

[DWD-Verarbeitungshinweise](https://www.dwd.de/DE/leistungen/opendata/help/warnungen/cap_dwd_implementation_notes_de_pdf.pdf?__blob=publicationFile&v=5),
[DWD CAP OpenData](https://opendata.dwd.de/weather/alerts/cap/).
Der Node ergänzt die offiziellen Warnkanäle und ersetzt sie nicht.

## Entwicklung und Release

```sh
npm ci --ignore-scripts
npm test
npm audit --omit=dev
npm pack --dry-run --ignore-scripts
```

Automatisierte Regressionstests verwenden simulierte HTTP-Antworten mit echter ZIP-
und XML-Verarbeitung. Vor produktiver Nutzung Live-Test und Node-RED-Testinstanz nutzen.
Beispiel-Flow: `examples/weatherwarnings-basic.json`.
GitHub Actions testet unterstützte Node-Versionen und überprüft vor Veröffentlichung
eines explizit gepushten Versionstags Version, Lockfile und Abhängigkeiten.
Vorabversionen werden mit dem npm-Dist-Tag `next` veröffentlicht. Versionsbump
pusht nicht mehr automatisch.

MIT © 2025 Gerd Rütten | [Änderungsprotokoll](CHANGELOG.md)
