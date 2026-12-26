module.exports = function (RED) {
    "use strict";
    const axios = require("axios");
    const AdmZip = require("adm-zip");
    const { parseStringPromise } = require("xml2js");

    const DATASETS = {
        COMMUNEUNION_CELLS_STAT: "COMMUNEUNION",
        DISTRICT_CELLS_STAT: "DISTRICT",
    };
    const DATASET_KEYS = Object.keys(DATASETS);
    const BASE_DIR = "https://opendata.dwd.de/weather/alerts/cap";
    const TIMEOUT_MS = 10000;
    const MAX_SOURCE_AGE_MS = 30 * 60 * 1000;
    const CACHE_MS = 60 * 1000;
    const ERROR_CACHE_MS = 15 * 1000;
    const MAX_DOWNLOAD_BYTES = 32 * 1024 * 1024;
    const MAX_UNZIP_BYTES = 128 * 1024 * 1024;

    // A single, unfiltered snapshot per Node-RED runtime. Never cache per region:
    // dynamic msg.warncell overrides must not leak cached alerts between regions.
    let lastGood = null;
    let lastAttempt = null;
    let inFlight = null;

    const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
    async function request(url, responseType) {
        for (let attempt = 0; ; attempt++) {
            try {
                const res = await axios.get(url, {
                    responseType,
                    timeout: TIMEOUT_MS,
                    signal: AbortSignal.timeout(TIMEOUT_MS),
                    maxContentLength: MAX_DOWNLOAD_BYTES,
                    maxRedirects: 0,
                    validateStatus: () => true,
                });
                if (res.status === 200) return res;
                const err = new Error(`HTTP ${res.status}`);
                err.status = res.status;
                throw err;
            } catch (err) {
                const retryable = err.status == null || err.status === 408 ||
                    err.status === 429 || err.status >= 500;
                if (attempt || !retryable) throw err;
                await delay(500);
            }
        }
    }

    function buildLatestZipUrl(key) {
        return `${BASE_DIR}/${key}/Z_CAP_C_EDZW_LATEST_PVW_STATUS_PREMIUMCELLS_${DATASETS[key]}_DE.zip`;
    }

    function timestampFromFilename(value) {
        const match = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/.exec(value);
        if (!match) return NaN;
        return Date.parse(`${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}Z`);
    }

    function assertFresh(timestamp) {
        const age = Date.now() - timestamp;
        if (!Number.isFinite(age) || age > MAX_SOURCE_AGE_MS || age < -5 * 60 * 1000) {
            throw new Error("Missing, expired or implausible DWD snapshot timestamp");
        }
    }

    async function findNewestZip(key) {
        const indexUrl = `${BASE_DIR}/${key}/`;
        const res = await request(indexUrl, "text");
        const re = new RegExp(
            `Z_CAP_C_EDZW_([0-9]{14})_PVW_STATUS_PREMIUMCELLS_${DATASETS[key]}_DE\\.zip`, "g"
        );
        const matches = [...String(res.data).matchAll(re)].sort((a, b) => b[1].localeCompare(a[1]));
        if (!matches.length) throw new Error("No timestamped STATUS ZIP in DWD directory");
        const sourceAt = timestampFromFilename(matches[0][1]);
        assertFresh(sourceAt);
        return { url: indexUrl + matches[0][0], sourceAt };
    }

    async function fetchDataset(key) {
        let url = buildLatestZipUrl(key);
        let sourceAt;
        let fallback = false;
        let res;
        try {
            res = await request(url, "arraybuffer");
            sourceAt = Date.parse(res.headers?.["last-modified"] || "");
            assertFresh(sourceAt);
        } catch (err) {
            // A missing/freshness-invalid LATEST pointer can be resolved via the
            // timestamped STATUS product, but a stale timestamp never becomes fresh.
            if (err.status !== 404 && !(res && res.status === 200)) throw err;
            const newest = await findNewestZip(key);
            url = newest.url;
            sourceAt = newest.sourceAt;
            fallback = true;
            res = await request(url, "arraybuffer");
        }
        assertFresh(sourceAt);
        const alerts = await parseCapFiles(unzipCapFiles(res.data), key);
        return { key, sourceUrl: url, sourceAt: new Date(sourceAt).toISOString(),
            fallback, alerts };
    }

    async function loadSnapshot(logFn) {
        const attemptedAt = new Date().toISOString();
        const results = await Promise.allSettled(DATASET_KEYS.map(fetchDataset));
        const datasets = results.map((result, index) => {
            if (result.status === "fulfilled") {
                const { alerts, ...details } = result.value;
                return { ...details, ok: true, count: alerts.length };
            }
            return { key: DATASET_KEYS[index], ok: false,
                error: String(result.reason?.message || result.reason) };
        });
        const partialAlerts = reconcileAlerts(results.flatMap(result =>
            result.status === "fulfilled" ? result.value.alerts : []));
        // Recheck freshness at the end of the cycle. Both datasets must be valid.
        let complete = datasets.every(ds => ds.ok);
        if (complete) {
            try { datasets.forEach(ds => assertFresh(Date.parse(ds.sourceAt))); }
            catch (err) { complete = false; datasets.push({ key: "snapshot", ok: false, error: err.message }); }
        }
        const checkedAt = new Date().toISOString();
        if (complete) {
            lastGood = { alerts: partialAlerts, fetchedAt: checkedAt, datasets };
        }
        const result = { complete, attemptedAt, checkedAt, datasets, partialAlerts,
            snapshot: lastGood };
        if (logFn) logFn(`[DWD-Warnings] ${JSON.stringify(datasets)}`);
        return result;
    }

    async function getSnapshot(logFn, forceRefresh = false) {
        if (inFlight) return inFlight;
        if (!forceRefresh && lastAttempt) {
            const ttl = lastAttempt.complete ? CACHE_MS : ERROR_CACHE_MS;
            const age = Date.now() - Date.parse(lastAttempt.checkedAt);
            if (age >= 0 && age < ttl) {
                // A cache hit must not extend either the last-success or source age.
                const fresh = !lastAttempt.complete || lastAttempt.datasets.every(ds => {
                    const sourceAge = Date.now() - Date.parse(ds.sourceAt);
                    return sourceAge <= MAX_SOURCE_AGE_MS && sourceAge >= -5 * 60 * 1000;
                });
                if (fresh) return lastAttempt;
            }
        }
        inFlight = loadSnapshot(logFn).then(result => (lastAttempt = result))
            .finally(() => { inFlight = null; });
        return inFlight;
    }

    // --- Helpers ---
    const asArray = (x) => (x == null ? [] : Array.isArray(x) ? x : [x]);
    const textOf = (node) =>
        typeof node === "string"
            ? node
            : node && typeof node._ === "string"
                ? node._
                : null;

    // CAP → Normalisierte Warnung
    function normalizeAlert(cap, srcName) {
        const a = cap.alert || cap["cap:alert"] || cap;
        if (!a) return null;

        const identifier = asArray(a.identifier).map(textOf)[0] || null;
        const sender = asArray(a.sender).map(textOf)[0] || null;
        const sent = asArray(a.sent).map(textOf)[0] || null;
        const status = asArray(a.status).map(textOf)[0] || null;
        const msgType = asArray(a.msgType).map(textOf)[0] || null;
        const scope = asArray(a.scope).map(textOf)[0] || null;

        const info = asArray(a.info).map((i) => {
            const lang = asArray(i.language).map(textOf)[0] || null;
            const category = asArray(i.category).map(textOf)[0] || null;
            const event = asArray(i.event).map(textOf)[0] || null;
            const urgency = asArray(i.urgency).map(textOf)[0] || null;
            const severity = asArray(i.severity).map(textOf)[0] || null;
            const certainty = asArray(i.certainty).map(textOf)[0] || null;
            const headline = asArray(i.headline).map(textOf)[0] || null;
            const description = asArray(i.description).map(textOf)[0] || null;
            const instruction = asArray(i.instruction).map(textOf)[0] || null;
            const onset = asArray(i.onset).map(textOf)[0] || asArray(i.effective).map(textOf)[0] || null;
            const responseTypes = asArray(i.responseType).map(textOf).filter(Boolean);
            // CAP 1.2 allows an omitted expiration; distinguish it from an invalid value.
            const expires = i.expires == null ? null : (asArray(i.expires).map(textOf)[0] ?? "");
            const senderName = asArray(i.senderName).map(textOf)[0] || null;

            // --- eventCode (z.B. DWD Typnummern) ---
            const eventCodes = asArray(i.eventCode).map((ec) => ({
                valueName: asArray(ec.valueName).map(textOf)[0] || null,
                value: asArray(ec.value).map(textOf)[0] || null,
            })).filter(x => x.valueName || x.value);

            // --- parameter (für "minimum temperature" etc.) ---
            const parameters = asArray(i.parameter).map((p) => ({
                valueName: asArray(p.valueName).map(textOf)[0] || null,
                value: asArray(p.value).map(textOf)[0] || null,
                unit: asArray(p.unit).map(textOf)[0] || null,
            })).filter(x => x.valueName || x.value);

            // --- areas / warncells sammeln (WICHTIG für Region-Name) ---
            const areas = asArray(i.area).map((ar) => {
                const areaDesc = asArray(ar.areaDesc).map(textOf)[0] || null;

                const warncells = asArray(ar.geocode)
                    .flatMap((gc) =>
                        asArray(gc.valueName).map(textOf).map((n, idx) => ({
                            name: n,
                            value: asArray(gc.value).map(textOf)[idx] || null,
                        }))
                    )
                    .filter((p) => (p.name || "").toUpperCase() === "WARNCELLID")
                    .map((p) => p.value)
                    .filter(Boolean);

                return { areaDesc, warncells };
            });

            const areaDescs = areas.map((x) => x.areaDesc).filter(Boolean);
            const warncells = areas.flatMap((x) => x.warncells || []).filter(Boolean);

            return {
                lang,
                category,
                event,
                urgency,
                severity,
                certainty,
                headline,
                description,
                instruction,
                onset,
                expires,
                responseTypes,
                senderName,
                areaDesc: areaDescs.join("; "),
                warncellIds: Array.from(new Set(warncells)),
                areas,
                eventCodes,
                parameters,
            };
        });

        const references = asArray(a.references).map(textOf)[0] || null;

        return {
            identifier,
            sender,
            sent,
            status,
            msgType,
            scope,
            info,
            references,
            source: srcName || null,
        };
    }

    // A genuinely empty ZIP is a valid STATUS snapshot. Unrecognized or
    // malformed entries are not equivalent to an empty warning list.
    function unzipCapFiles(data) {
        const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data);
        if (buffer.length < 22 || buffer.length > MAX_DOWNLOAD_BYTES ||
            ![0x04034b50, 0x06054b50].includes(buffer.readUInt32LE(0))) {
            throw new Error("Invalid DWD ZIP");
        }
        const zip = new AdmZip(buffer);
        const entries = zip.getEntries().filter(e => !e.isDirectory);
        if (!entries.length && buffer.readUInt32LE(0) !== 0x06054b50) {
            throw new Error("Nonempty ZIP has no CAP entries");
        }
        let total = 0;
        return entries.map(ent => {
            if (!/\.(xml|cap)$/i.test(ent.entryName)) {
                throw new Error(`Unexpected ZIP entry: ${ent.entryName}`);
            }
            total += ent.header.size;
            if (total > MAX_UNZIP_BYTES) throw new Error("DWD ZIP uncompressed size limit exceeded");
            const bytes = ent.getData();
            if (bytes.length !== ent.header.size) throw new Error("DWD ZIP entry size mismatch");
            return { name: ent.entryName, xml: bytes.toString("utf8") };
        });
    }

    async function parseCapFiles(xmlFiles, datasetKey) {
        const out = [];
        for (const f of xmlFiles) {
            try {
                if (/<!DOCTYPE|<!ENTITY/i.test(f.xml)) throw new Error("DTD/entity not supported");
                const obj = await parseStringPromise(f.xml, {
                    explicitArray: true, mergeAttrs: true,
                    tagNameProcessors: [name => name.replace(/^.*:/, "")],
                });
                let capAlerts;
                if (obj.alert) capAlerts = [obj.alert];
                else if (obj.feed) {
                    capAlerts = asArray(obj.feed.entry).flatMap(entry =>
                        asArray(entry.content).flatMap(content => asArray(content.alert)));
                    if (asArray(obj.feed.entry).length !== capAlerts.length) {
                        throw new Error("Unrecognized Atom entry");
                    }
                } else throw new Error("Unexpected XML root");

                // Reject incomplete CAP records instead of generating a false all-clear.
                for (const alert of capAlerts) {
                    const norm = normalizeAlert({ alert }, `${datasetKey}:${f.name}`);
                    if (!norm.identifier || !norm.sender || !Number.isFinite(Date.parse(norm.sent)) ||
                        !norm.status || !norm.msgType || !norm.scope) {
                        throw new Error("Incomplete CAP alert header");
                    }
                    if (norm.status === "Actual" && norm.scope === "Public" &&
                        ["Alert", "Update"].includes(norm.msgType) &&
                        (!norm.info.length || norm.info.some(inf =>
                            !inf.event || !inf.areas.length || !inf.warncellIds.length ||
                            (inf.expires !== null && !Number.isFinite(Date.parse(inf.expires)))))) {
                        throw new Error("Incomplete CAP warning info");
                    }
                    out.push(norm);
                }
            } catch (err) {
                throw new Error(`${f.name}: ${err.message}`);
            }
        }
        return out;
    }

    function reconcileAlerts(alerts) {
        const actual = alerts.filter(a => a.status === "Actual" && a.scope === "Public");
        const superseded = new Set();
        for (const a of actual) {
            if (!["Update", "Cancel"].includes(a.msgType)) continue;
            for (const ref of String(a.references || "").split(/\s+/)) {
                const [sender, identifier] = ref.split(",");
                if (sender && identifier) superseded.add(`${sender}|${identifier}`);
            }
        }
        const seen = new Set();
        return actual.filter(a => {
            const key = `${a.sender}|${a.identifier}`;
            if (!["Alert", "Update"].includes(a.msgType) || superseded.has(key) || seen.has(key) ||
                a.info.some(i => i.responseTypes.includes("AllClear"))) return false;
            seen.add(key);
            return true;
        });
    }

    // We only support ONE warncell id. If multiple are provided, we take the first.
    function parseSingleWarncell(input) {
        if (!input) return null;
        const first = String(input)
            .split(/[,\s;]+/g)
            .map((s) => s.trim())
            .filter(Boolean)[0];
        return first || null;
    }

    function parseAreaNames(input) {
        if (!input) return null;
        const list = String(input)
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean)
            .map((s) => normalizeAreaName(s));
        return list.length ? new Set(list) : null;
    }

    const normalizeAreaName = value => String(value || "").normalize("NFC").trim()
        .replace(/\s+/g, " ").toLocaleLowerCase("de-DE");

    function selectAlerts(alerts, warncellId, names, activeOnly, now) {
        return alerts.flatMap(a => {
            const info = a.info.filter(inf => {
                if (activeOnly && inf.expires !== null && Date.parse(inf.expires) <= now) return false;
                if (!warncellId && !names) return true;
                return inf.warncellIds.includes(warncellId) ||
                    (names && inf.areas.some(ar => names.has(normalizeAreaName(ar.areaDesc))));
            });
            if (!info.length) return [];
            return [{ ...a, info, ...(warncellId ? { filterWarncellId: warncellId } : {}) }];
        });
    }

    function severityToLevel(sev) {
        switch ((sev || "").toLowerCase()) {
            case "minor": return 1;
            case "moderate": return 2;
            case "severe": return 3;
            case "extreme": return 4;
            default: return null;
        }
    }

    function levelToColor(level) {
        switch (level) {
            case 1: return "#ffeb3b"; // gelb
            case 2: return "#ff9800"; // orange
            case 3: return "#f44336"; // rot
            case 4: return "#9c27b0"; // violett
            default: return null;
        }
    }

    function pickInfo(alert, preferLangPrefix = "de") {
        const infos = asArray(alert.info);
        if (!infos.length) return null;
        // bevorzugt de-DE / en-GB ...
        const hit = infos.find(i => (i.lang || "").toLowerCase().startsWith(preferLangPrefix));
        return hit || infos[0];
    }

    function buildPrettyOutput(alerts, warncellId, preferLangPrefix = "de") {
        const list = asArray(alerts);

        // Region-Name aus passender Area ziehen
        let regionName = null;
        for (const a of list) {
            const inf = pickInfo(a, preferLangPrefix);
            if (!inf) continue;
            const area = asArray(inf.areas).find(ar => asArray(ar.warncells).includes(warncellId));
            if (area && area.areaDesc) { regionName = area.areaDesc; break; }
        }

        // letzter Zeitstempel
        const lastSent = list
            .map(a => Date.parse(a.sent))
            .filter(x => !Number.isNaN(x))
            .sort((a,b)=>b-a)[0];
        const lastUpdateIso = lastSent ? new Date(lastSent).toISOString() : null;

        const warnings = list.map((a, idx) => {
            const inf = pickInfo(a, preferLangPrefix) || {};
            const level = severityToLevel(inf.severity);
            const color = levelToColor(level);

            // DWD Typcode heuristisch aus eventCodes holen
            // häufig ist valueName "II" oder "EVENTTYPE"
            const typeCode =
                asArray(inf.eventCodes).find(ec => (ec.valueName || "").toUpperCase() === "II")?.value
                || asArray(inf.eventCodes)[0]?.value
                || null;

            // Parameters hübsch mappen
            const params = {};
            for (const p of asArray(inf.parameters)) {
                if (!p.valueName) continue;
                const key = p.valueName;
                params[key] = p.unit ? `${p.value} [${p.unit}]` : p.value;
            }

            return {
                warningNumber: idx + 1,
                name: inf.event || null,
                type: typeCode,
                level,
                headline: inf.headline || null,
                description: inf.description || null,
                instruction: inf.instruction || null,
                start: inf.onset || null,
                end: inf.expires || null,
                parameters: params,
                color,
                identifier: a.identifier || null,
                sent: a.sent || null,
                msgType: a.msgType || null,
                references: a.references || null,
                dataset: (a.source || "").split(":")[0] || null,
                filterWarncellId: warncellId,
            };
        });

        return {
            region: {
                name: regionName || null,
                id: warncellId || null,
                lastUpdate: lastUpdateIso,
                warningCount: warnings.length,
            },
            warnings,
        };
    }

    // ---- Node-RED Runtime ----
    function WarningsNode(config) {
        RED.nodes.createNode(this, config);
        const node = this;
        node.name = config.name;
        node.warncells = config.warncells ?? config.warncellId ?? "";
        node.areaNameMatch = !!config.areaNameMatch;
        node.extraAreaNames = config.extraAreaNames || "";
        node.activeOnly = (config.activeOnly ?? config.onlyActive) !== false;
        node.staleAllow = (config.staleAllow ?? config.allowStale) !== false;
        node.autoRefresh = Number(config.autoRefresh || 0);
        node.fetchOnDeploy = config.fetchOnDeploy !== false;
        node.diag = !!config.diag;

        let refreshTimer = null;
        let closed = false;
        let pending = 0;
        let queue = Promise.resolve();
        const logFn = node.diag ? m => node.log(m) : null;

        const t = (key, params) => {
            for (const ns of ["node-red-contrib-dwd-weatherwarnings/dwd-weatherwarnings:", "dwd-weatherwarnings:", ""]) {
                const k = ns + key;
                const value = RED._(k, params);
                if (value && value !== k) return value;
            }
            return key;
        };

        function setStatus(text, shape = "dot", color = "green") {
            if (!closed) node.status(text ? { fill: color, shape, text } : {});
        }

        function paramsFor(msg) {
            const id = parseSingleWarncell(msg.warncell ?? msg.warncells ?? msg.warncellId ?? node.warncells);
            if (id && !/^\d{9}$/.test(id)) throw new Error("Invalid Warncell-ID (expected 9 digits)");
            const areaNameMatch = msg.areaNameMatch != null ? !!msg.areaNameMatch : node.areaNameMatch;
            const names = areaNameMatch ? parseAreaNames(msg.extraAreaNames ?? node.extraAreaNames) : null;
            if (areaNameMatch && !id && !names) throw new Error("Area matching enabled without an area name or Warncell-ID");
            return { id, areaNameMatch, names,
                activeOnly: (msg.activeOnly ?? msg.onlyActive ?? node.activeOnly) !== false,
                staleAllow: (msg.staleAllow ?? msg.allowStale ?? node.staleAllow) !== false };
        }

        async function runFetch(msg, send) {
            if (closed) return;
            setStatus(t("runtime.statusLoading"), "ring", "blue");
            const opts = paramsFor(msg);
            const attempt = await getSnapshot(logFn, msg.forceRefresh === true);
            if (closed) return;
            const snapshot = attempt.complete || opts.staleAllow ? attempt.snapshot : null;
            // A stale snapshot represents the last successful observation, not today's
            // warning situation. Never expire cached alerts into an invented all-clear.
            const now = attempt.complete ? Date.now() : Date.parse(snapshot?.fetchedAt || attempt.checkedAt);
            const alerts = snapshot ? selectAlerts(snapshot.alerts, opts.id, opts.names, opts.activeOnly, now) : [];
            const state = attempt.complete ? (alerts.length ? "WARNING" : "OK") : snapshot ? "STALE" : "ERROR";
            const editorLang = String(RED.settings?.lang || "en-US").toLowerCase();
            const lang = String(msg.lang || editorLang).toLowerCase().startsWith("en") ? "en" : "de";
            const pretty = buildPrettyOutput(alerts, opts.id, lang);
            if (attempt.complete && !alerts.length) {
                pretty.noWarnings = true;
                pretty.message = t("runtime.messageNoWarnings");
            } else if (!attempt.complete) {
                pretty.noWarnings = null;
                if (!snapshot) pretty.region.warningCount = null;
                pretty.message = t(state === "STALE" ? "runtime.messageStale" : "runtime.messageUnavailable");
            }

            const out = {
                ...msg,
                payload: pretty,
                alerts,
                _meta: {
                    source: "DWD WARN_L CAP ZIP",
                    state,
                    valid: attempt.complete,
                    stale: state === "STALE",
                    fetchedAt: snapshot?.fetchedAt || null,
                    lastSuccessAt: attempt.snapshot?.fetchedAt || null,
                    attemptedAt: attempt.attemptedAt,
                    checkedAt: attempt.checkedAt,
                    ageSeconds: snapshot ? Math.max(0, Math.floor((Date.now() - Date.parse(snapshot.fetchedAt)) / 1000)) : null,
                    total: snapshot ? alerts.length : null,
                    datasets: attempt.datasets,
                    snapshotDatasets: snapshot?.datasets || null,
                    // Newly observed positive warnings from a partial snapshot are
                    // diagnostic only; absence is never an authoritative all-clear.
                    partialAlerts: attempt.complete ? [] : selectAlerts(attempt.partialAlerts, opts.id, opts.names, opts.activeOnly, Date.now()),
                    used: {
                        warncellId: opts.id,
                        areaNameMatch: opts.areaNameMatch,
                        extraAreaNames: Array.from(opts.names || []),
                        onlyActive: opts.activeOnly,
                        staleAllow: opts.staleAllow,
                        datasets: DATASET_KEYS,
                    },
                    configured: {
                        warncellId: parseSingleWarncell(node.warncells),
                        areaNameMatch: node.areaNameMatch,
                        extraAreaNames: String(node.extraAreaNames).split(",").map(s => s.trim()).filter(Boolean),
                        onlyActive: node.activeOnly,
                        staleAllow: node.staleAllow,
                    },
                },
            };
            // Clone nested objects so downstream nodes cannot mutate the shared cache.
            const clone = obj => JSON.parse(JSON.stringify(obj));
            out.payload = clone(out.payload);
            out.alerts = clone(out.alerts);
            out._meta = clone(out._meta);
            if (state === "OK") setStatus(t("runtime.statusNone"));
            else if (state === "WARNING") setStatus(t("runtime.statusCount", { count: alerts.length }), "dot", "yellow");
            else if (state === "STALE") setStatus(t("runtime.statusStale", { count: alerts.length }), "ring", "yellow");
            else setStatus(t("runtime.statusError"), "ring", "red");

            // Output 1 remains the legacy warning stream, but only for authoritative
            // results. Output 2 always reports availability, including stale data.
            send([attempt.complete ? out : null, { ...out, payload: clone(out.payload), alerts: clone(out.alerts), _meta: clone(out._meta) }]);
        }

        function enqueue(msg = {}, send, done, automatic = false) {
            send = send || node.send.bind(node);
            done = done || (err => { if (err) node.error(err, msg); });
            if (closed || (automatic && pending > 0)) { done(); return; }
            pending++;
            queue = queue.then(() => runFetch(msg, send))
                .then(() => done(), err => {
                    if (!closed) {
                        setStatus(t("runtime.statusError"), "ring", "red");
                        send([null, { ...msg, payload: { region: { warningCount: null }, warnings: [], noWarnings: null },
                            alerts: [], _meta: { state: "ERROR", valid: false, stale: false,
                                total: null, fetchedAt: null, error: String(err.message || err) } }]);
                    }
                    done(err);
                }).finally(() => { pending--; });
        }

        node.on("input", (msg, send, done) => enqueue(msg, send, done));
        node.on("close", () => {
            closed = true;
            if (refreshTimer) clearInterval(refreshTimer);
            node.status({});
        });
        if (Number.isFinite(node.autoRefresh) && node.autoRefresh > 0) {
            refreshTimer = setInterval(() => enqueue({}, undefined, undefined, true),
                Math.max(1000, Math.min(2147483647, node.autoRefresh * 1000)));
        }
        if (node.fetchOnDeploy) enqueue({}, undefined, undefined, true);
        else setStatus(t("runtime.statusReady"));
    }

    RED.nodes.registerType("dwd-weatherwarnings", WarningsNode);
};
