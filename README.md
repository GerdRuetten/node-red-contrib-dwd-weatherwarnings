# node-red-contrib-dwd-weatherwarnings

Node-RED node for official German Weather Service (DWD) CAP weather warnings.
English | [Deutsch](README_de.md)

## Install

Requires Node.js >=18 and Node-RED >=3. It can be installed from the Palette Manager
or from the Node-RED user directory:

```sh
npm install node-red-contrib-dwd-weatherwarnings
```

**Upgrading to 1.4.0:** Existing warning flows can continue to use output 1.
Connect the new second output to monitor data availability, and review the migration
notes below before upgrading a production flow.

## Configuration

- One nine-digit Warncell ID per node (empty = nationwide unless names are supplied).
  [Official Warncell IDs](https://www.dwd.de/DE/leistungen/opendata/help/warnungen/cap_warncellids_csv.html).
- Optional area name matching: full, exact names (case-insensitive), e.g. `Stadt Bedburg` or
  `Düsseldorf-Mitte/West`; use comma-separated names. The filter is ID OR name.
- Only active & future: exclude expired alerts; include future warnings. CAP warnings without
  an expiration are retained while present in the current valid STATUS snapshot (`end: null`).
  An explicitly invalid expiration is a data error.
- Allow stale: provide the last successful snapshot on output 2 during outages.
- Auto-refresh: seconds, 0 = manual trigger only. Suggested 120–300 seconds.
- Fetch on deploy and diagnostics.

Input overrides: `msg.warncell` (aliases `warncells`, `warncellId`),
`msg.areaNameMatch`, `msg.extraAreaNames`, `msg.activeOnly` (alias `onlyActive`),
`msg.staleAllow` (alias `allowStale`), `msg.lang` (de/en) and
`msg.forceRefresh` (true bypasses TTL but shares an in-flight request).
Existing message properties such as topic and _msgid are preserved.

## Outputs and upgrade from 1.3.x

**Output 1 – valid warnings:** unchanged successful output shape:
`msg.payload.region` (name, id, lastUpdate, warningCount), `msg.payload.warnings`,
`msg.alerts` (normalized CAP records), and `msg._meta`.
A valid empty warning list has `payload.noWarnings === true`.
Warnings contain name, type, level, headline, description, instruction, start/end,
parameters, color, identifier, dataset, filterWarncellId and added CAP message details.

**Output 2 – data availability:** same shape on success, explicit status on failure.

| _meta.state | _meta.valid | Output 1 | Output 2 |
|---|---|---|---|
| OK | true | confirmed zero warnings | same valid data |
| WARNING | true | current/future warnings | same valid data |
| STALE | false | no message | last successful snapshot, if allowed |
| ERROR | false | no message | no reliable complete snapshot |

**Do not interpret an empty list on output 2 as an all-clear.** For notifications and
dashboard warning updates, use output 1 or require `_meta.valid === true`.
On output 2, `payload.noWarnings` is null when data is invalid; `_meta.total`
and `payload.region.warningCount` are null if no snapshot is provided. STALE
reflects the last successful observation, even if a cached warning has since expired.
A stale cached zero is not a current all-clear.

`_meta.fetchedAt` is the snapshot fetch time, never rewritten on a cache hit.
`lastSuccessAt`, `attemptedAt`, `checkedAt` and `ageSeconds` support monitoring.
`datasets` lists each latest attempted source, success/failure, timestamp and fallback;
`snapshotDatasets` identifies the cached snapshot sources. `partialAlerts` contains
positive observations from independently successful datasets on an incomplete cycle;
these are diagnostic, not a complete warning state.

Wire output 2 to availability/diagnostic monitoring. Existing output-1 connections
continue to receive valid messages; **during failure they now deliberately receive nothing**.
Change legacy substring name filters to exact full names or explicit IDs.
The first output no longer emits cached snapshots. Cache is in memory only, not persistent.

## Source and reliability

Both DWD CAP STATUS datasets are downloaded in parallel, validated and cached for
60 seconds across node instances of the same runtime. Failed attempts are reused
for 15 seconds to prevent request storms. One in-flight download is shared.
Each HTTP request has a 10-second bound and one retry for transient failures.
The latest ZIP is validated against Last-Modified; a missing/old timestamp or a
404 triggers discovery of a timestamped STATUS ZIP. Source age must be <=30 minutes.
If either dataset fails, the combined result is not authoritative. No false all-clear
is emitted on output 1. A successful empty snapshot replaces the old one.
The source is a STATUS product, not an incremental DIFFERENCE product.
Only Actual/Public Alert and Update messages are considered; references, Cancel and
AllClear records are handled defensively; duplicate sender/identifier pairs are removed.

Reference: [DWD CAP processing notes](https://www.dwd.de/DE/leistungen/opendata/help/warnungen/cap_dwd_implementation_notes_de_pdf.pdf?__blob=publicationFile&v=5),
[DWD products](https://opendata.dwd.de/weather/alerts/cap/). This node supplements,
not replaces, official emergency/weather warning channels.

## Test and release

```sh
npm ci --ignore-scripts
npm test
npm audit --omit=dev
npm pack --dry-run --ignore-scripts
```

Tests simulate transport failures with real CAP XML and ZIP decoding; a live
DWD and Node-RED staging test is required before production. No automated test
sends mobile notifications. The example flow is in `examples/weatherwarnings-basic.json`.
GitHub Actions runs tests on supported Node.js versions and checks version/lockfile and
dependency audit before publishing an explicitly pushed version tag. Prereleases use npm's
`next` tag. Bumping the version locally no longer pushes a tag automatically.

MIT © 2025 Gerd Rütten | [Changelog](CHANGELOG.md)
