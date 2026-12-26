"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const axios = require("axios");
const AdmZip = require("adm-zip");
const register = require("../nodes/dwd-weatherwarnings");
const bedburg = "805362004";
const bergheim = "805362008";
const sender = "dwd@example.invalid";
const iso = (offset = 0) => new Date(Date.now() + offset).toISOString();
const header = () => ({ "last-modified": new Date().toUTCString() });
const zip = (...xml) => {
    const z = new AdmZip();
    xml.forEach((value, i) => z.addFile(`alert-${i}.xml`, Buffer.from(value)));
    return z.toBuffer();
};
const cap = ({ id = "wind", cell = bedburg, area = "Stadt Bedburg", event = "WINDBÖEN",
    type = "Alert", status = "Actual", scope = "Public", refs = "", response = "",
    start = iso(60 * 60 * 1000), end = iso(3 * 60 * 60 * 1000), sent = iso(-60000),
    language = "de-DE" } = {}) => `<?xml version="1.0"?>
<alert xmlns="urn:oasis:names:tc:emergency:cap:1.2"><identifier>${id}</identifier>
<sender>${sender}</sender><sent>${sent}</sent><status>${status}</status>
<msgType>${type}</msgType><scope>${scope}</scope><references>${refs}</references>
<info><language>${language}</language><category>Met</category><event>${event}</event>
<urgency>Future</urgency><severity>Minor</severity><certainty>Likely</certainty>
<responseType>${response}</responseType><eventCode><valueName>II</valueName><value>51</value></eventCode>
<headline>${event}</headline><description>Test</description><instruction>Test</instruction>
<onset>${start}</onset>${end === null ? "" : `<expires>${end}</expires>`}<area><areaDesc>${area}</areaDesc>
<geocode><valueName>WARNCELLID</valueName><value>${cell}</value></geocode></area></info></alert>`;
function harness(t, get) {
    const calls = [];
    t.mock.method(axios, "get", async (url, opts) => {
        calls.push({url, opts});
        return get(url, opts);
    });
    let Constructor;
    const RED = {
        settings: { lang: "de" }, _: k => k,
        nodes: {
            registerType(name, Ctor) { assert.equal(name, "dwd-weatherwarnings"); Constructor = Ctor; },
            createNode(node) {
                node.handlers = {};
                node.statuses = [];
                node.messages = [];
                node.errors = [];
                node.on = (event, handler) => { node.handlers[event] = handler; };
                node.status = value => node.statuses.push(value);
                node.log = () => {};
                node.error = err => node.errors.push(err);
                node.send = value => node.messages.push(value);
            }
        }
    };
    register(RED);
    const nodes = [];
    t.after(() => nodes.forEach(n => n.handlers.close()));
    const create = (config = {}) => {
        const node = new Constructor({ fetchOnDeploy: false, warncells: bedburg, ...config });
        nodes.push(node);
        return node;
    };
    const input = (node, msg = {}) => new Promise(resolve => {
        const result = [];
        node.handlers.input(msg, out => result.push(out), error => resolve({out: result[0], error}));
    });
    return { create, input, calls };
}
const ok = data => ({ status: 200, headers: header(), data });
const freshPair = data => url => ok(url.includes("COMMUNEUNION") ? data : zip());
const status = result => result.out[1]._meta.state;

test("future warning, valid payload, old contract and topic preserved", async t => {
    const h = harness(t, freshPair(zip(cap())));
    const {out} = await h.input(h.create(), {topic: "bedburg", _msgid: "abc"});
    assert.equal(out[0]._meta.state, "WARNING");
    assert.equal(out[0].payload.warnings[0].level, 1);
    assert.equal(out[0].payload.warnings[0].type, "51");
    assert.equal(out[0].payload.warnings[0].filterWarncellId, bedburg);
    assert.equal(out[0].payload.region.name, "Stadt Bedburg");
    assert.equal(out[0].topic, "bedburg");
    assert.equal(out[0]._msgid, "abc");
    assert.equal(h.calls.length, 2);
    assert.ok(h.calls.every(c => c.opts.timeout === 10000 && c.opts.signal));
});

test("successful empty snapshot clears warning (staleAllow enabled)", async t => {
    let data = zip(cap());
    const h = harness(t, url => ok(url.includes("COMMUNEUNION") ? data : zip()));
    const node = h.create();
    assert.equal(status(await h.input(node)), "WARNING");
    data = zip();
    const r = await h.input(node, {forceRefresh: true});
    assert.equal(status(r), "OK");
    assert.equal(r.out[0].payload.region.warningCount, 0);
    assert.equal(r.out[0].payload.noWarnings, true);
    assert.equal(r.out[0]._meta.stale, false);
});

test("valid empty region across a nonempty national feed is authoritative", async t => {
    const h = harness(t, freshPair(zip(cap({cell: bergheim, area:"Stadt Bergheim"}))));
    const r = await h.input(h.create());
    assert.equal(status(r), "OK");
    assert.equal(r.out[0].payload.noWarnings, true);
});

test("all failed without cache -> ERROR and no first-output all-clear", async t => {
    const h = harness(t, async () => ({status: 502}));
    const r = await h.input(h.create());
    assert.equal(status(r), "ERROR");
    assert.equal(r.out[0], null);
    assert.equal(r.out[1].payload.noWarnings, null);
    assert.equal(r.out[1]._meta.total, null);
    assert.equal(h.calls.length, 4);
});

test("partial failure after warning retains last good snapshot only on status port", async t => {
    let failed = false;
    const h = harness(t, url => failed && url.includes("COMMUNEUNION") ?
        {status: 502} : ok(url.includes("COMMUNEUNION") ? zip(cap()) : zip()));
    const n = h.create();
    const first = await h.input(n);
    failed = true;
    const r = await h.input(n, {forceRefresh: true});
    assert.equal(status(r), "STALE");
    assert.equal(r.out[0], null);
    assert.equal(r.out[1].alerts.length, 1);
    assert.equal(r.out[1].payload.noWarnings, null);
    assert.equal(r.out[1]._meta.fetchedAt, first.out[0]._meta.fetchedAt);
    assert.equal(r.out[1]._meta.lastSuccessAt, first.out[0]._meta.fetchedAt);
    assert.ok(r.out[1]._meta.datasets.some(ds => !ds.ok));
    const off = await h.input(n, {staleAllow: false});
    assert.equal(status(off), "ERROR");
    assert.equal(off.out[1]._meta.fetchedAt, null);
    assert.equal(off.out[1]._meta.lastSuccessAt, first.out[0]._meta.fetchedAt);
});

test("partial positive warning is exposed as diagnostic, never an authoritative snapshot", async t => {
    const h = harness(t, url => url.includes("DISTRICT") ? {status: 503} : ok(zip(cap())));
    const r = await h.input(h.create());
    assert.equal(status(r), "ERROR");
    assert.equal(r.out[0], null);
    assert.equal(r.out[1]._meta.partialAlerts.length, 1);
});

test("cached empty snapshot on failure does not generate noWarnings=true", async t => {
    let fail = false;
    const h = harness(t, () => fail ? {status: 403} : ok(zip()));
    const n = h.create();
    assert.equal(status(await h.input(n)), "OK");
    fail = true;
    const r = await h.input(n, {forceRefresh: true});
    assert.equal(status(r), "STALE");
    assert.equal(r.out[0], null);
    assert.equal(r.out[1].payload.noWarnings, null);
});

test("concurrent nodes share two requests, cached dynamic filters never leak", async t => {
    const h = harness(t, freshPair(zip(cap(), cap({id:"rain", cell:bergheim, area:"Stadt Bergheim"}))));
    const [a,b] = await Promise.all([h.input(h.create()), h.input(h.create({warncells:bergheim}))]);
    assert.equal(a.out[0].alerts[0].identifier, "wind");
    assert.equal(b.out[0].alerts[0].identifier, "rain");
    assert.equal(h.calls.length, 2);
    const n = h.create();
    const first = await h.input(n);
    first.out[0].alerts[0].info[0].event = "mutated";
    const second = await h.input(n, {warncell: bergheim});
    assert.equal(second.out[0].alerts[0].identifier, "rain");
    assert.equal((await h.input(n)).out[0].alerts[0].info[0].event, "WINDBÖEN");
    assert.equal(h.calls.length, 2);
});

test("dynamic filter changes with stale snapshot use corresponding region", async t => {
    let fail = false;
    const h = harness(t, url => fail ? {status: 403} :
        freshPair(zip(cap(), cap({id:"rain", cell:bergheim, area:"Stadt Bergheim"})))(url));
    const n = h.create();
    await h.input(n);
    fail = true;
    const r = await h.input(n, {warncell:bergheim, forceRefresh:true});
    assert.equal(status(r), "STALE");
    assert.equal(r.out[1].alerts[0].identifier, "rain");
});

test("name fallback is exact, not Bedburg-Hau substring", async t => {
    const h = harness(t, freshPair(zip(cap({id:"wrong",cell:"805154004",area:"Stadt Bedburg-Hau"}),
        cap({id:"right",cell:"805362004",area:"Stadt Bedburg"}))));
    const r = await h.input(h.create({warncells:"", areaNameMatch:true, extraAreaNames:"  STADT BEDBURG "}));
    assert.deepEqual(r.out[0].alerts.map(a=>a.identifier), ["right"]);
});

test("both matching warnings retained; duplicate CAP identifier deduped", async t => {
    const h = harness(t, url => ok(url.includes("COMMUNEUNION") ? zip(cap(), cap({id:"frost",event:"FROST"})) : zip(cap())));
    const r = await h.input(h.create());
    assert.equal(r.out[0].alerts.length, 2);
});

test("expired warnings filtered; activeOnly false retains them", async t => {
    const h = harness(t, freshPair(zip(cap({start:iso(-5000),end:iso(-1000)}))));
    const n = h.create();
    assert.equal(status(await h.input(n)), "OK");
    assert.equal(status(await h.input(n, {activeOnly:false})), "WARNING");
});

test("CAP without expiry remains valid, is region-filtered and clears on a fresh snapshot", async t => {
    const coast = "501000008";
    let data = zip(cap(), cap({id:"coast", cell:coast, area:"Östlich Rügen", event:"STARKWIND", end:null}));
    const h = harness(t, url => ok(url.includes("COMMUNEUNION") ? data : zip()));
    const n = h.create();
    const local = await h.input(n);
    assert.equal(status(local), "WARNING");
    assert.equal(local.out[0].payload.warnings.length, 1);
    assert.equal(local.out[0].payload.warnings[0].name, "WINDBÖEN");
    const coastal = await h.input(n, {warncell:coast});
    assert.equal(status(coastal), "WARNING");
    assert.equal(coastal.out[0].payload.warnings[0].end, null);
    data = zip(cap());
    const cleared = await h.input(n, {warncell:coast, forceRefresh:true});
    assert.equal(status(cleared), "OK");
    assert.equal(cleared.out[0].payload.noWarnings, true);
});

test("explicit invalid or empty CAP expiry fails closed", async t => {
    let data = zip(cap({end:"not-a-date"}));
    const h = harness(t, url => ok(url.includes("COMMUNEUNION") ? data : zip()));
    const n = h.create();
    for (const end of ["not-a-date", ""]) {
        data = zip(cap({end}));
        const r = await h.input(n, {forceRefresh:true});
        assert.equal(status(r), "ERROR");
        assert.equal(r.out[0], null);
        assert.equal(r.out[1].payload.noWarnings, null);
    }
});

test("updates supersede references, cancellations and AllClear never warning rows", async t => {
    const ref = `${sender},wind,${iso(-60000)}`;
    const h = harness(t, freshPair(zip(cap(), cap({id:"update",type:"Update",refs:ref}),
        cap({id:"cancel",type:"Cancel",refs:`${sender},update,${iso(-60000)}`}),
        cap({id:"clear",type:"Update",response:"AllClear"}))));
    assert.equal(status(await h.input(h.create())), "OK");
});

test("test and private messages do not become public warnings", async t => {
    const h = harness(t, freshPair(zip(cap({id:"test",status:"Test"}), cap({id:"private",scope:"Private"}))));
    assert.equal(status(await h.input(h.create())), "OK");
});

test("corrupt XML, structurally invalid CAP and invalid ZIP are errors", async t => {
    let data = zip("<alert><broken>");
    const h = harness(t, url => ok(url.includes("COMMUNEUNION") ? data : zip()));
    const n = h.create();
    assert.equal(status(await h.input(n)), "ERROR");
    data = zip("<html>error</html>");
    assert.equal(status(await h.input(n,{forceRefresh:true})), "ERROR");
    data = zip("<alert/>");
    assert.equal(status(await h.input(n,{forceRefresh:true})), "ERROR");
    data = Buffer.from("not a zip");
    assert.equal(status(await h.input(n,{forceRefresh:true})), "ERROR");
});

test("fresh timestamped directory fallback on 404", async t => {
    const timestamp = new Date().toISOString().replace(/[-:T]/g,"").slice(0,14);
    const h = harness(t, url => {
        if (url.includes("LATEST")) return {status:404};
        if (url.endsWith("/")) return {status:200,data:`Z_CAP_C_EDZW_${timestamp}_PVW_STATUS_PREMIUMCELLS_${url.includes("COMMUNEUNION")?"COMMUNEUNION":"DISTRICT"}_DE.zip`};
        return freshPair(zip(cap()))(url);
    });
    const r = await h.input(h.create());
    assert.equal(status(r), "WARNING");
    assert.ok(r.out[0]._meta.datasets.every(ds=>ds.fallback));
    assert.equal(h.calls.length, 6);
});

test("outdated LATEST and directory snapshot fail closed", async t => {
    const h = harness(t, url => url.endsWith("/") ?
        {status:200,data:`Z_CAP_C_EDZW_20000101000000_PVW_STATUS_PREMIUMCELLS_${url.includes("COMMUNEUNION")?"COMMUNEUNION":"DISTRICT"}_DE.zip`} :
        {status:200,data:zip(),headers:{"last-modified":"Sat, 01 Jan 2000 00:00:00 GMT"}});
    assert.equal(status(await h.input(h.create())), "ERROR");
});

test("malformed Warncell-ID never silently means nationwide", async t => {
    const h = harness(t, freshPair(zip(cap())));
    const r = await h.input(h.create({warncells:"typo"}));
    assert.equal(status(r), "ERROR");
    assert.equal(r.out[0], null);
    assert.ok(r.error);
    assert.equal(h.calls.length,0);
});

test("recover after an error and emit verified all-clear", async t => {
    let fail = true;
    const h = harness(t, () => fail ? {status: 403} : ok(zip()));
    const n = h.create();
    assert.equal(status(await h.input(n)), "ERROR");
    fail = false;
    const r = await h.input(n,{forceRefresh:true});
    assert.equal(status(r), "OK");
    assert.equal(r.out[0].payload.noWarnings,true);
});

test("network timeout is retried and recoverable", async t => {
    const attempts = new Map();
    const h = harness(t, url => {
        attempts.set(url,(attempts.get(url)||0)+1);
        if(attempts.get(url)===1) throw Object.assign(new Error("timeout"),{code:"ECONNABORTED"});
        return freshPair(zip(cap()))(url);
    });
    const r = await h.input(h.create());
    assert.equal(status(r),"WARNING");
    assert.equal(h.calls.length,4);
});

test("qualified CAP XML and an exact name match are parsed", async t => {
    const xml = cap().replace(/xmlns="/,'xmlns:cap="').replace(/<(\/?)([a-zA-Z][a-zA-Z0-9]*)/g,"<$1cap:$2");
    const h = harness(t, freshPair(zip(xml)));
    assert.equal(status(await h.input(h.create())), "WARNING");
});

test("staleAllow false is compatible with a fresh timestamped 404 fallback", async t => {
    const timestamp = new Date().toISOString().replace(/[-:T]/g,"").slice(0,14);
    const h = harness(t, url => {
        if (url.includes("LATEST")) return {status:404};
        if (url.endsWith("/")) return {status:200,data:`Z_CAP_C_EDZW_${timestamp}_PVW_STATUS_PREMIUMCELLS_${url.includes("COMMUNEUNION")?"COMMUNEUNION":"DISTRICT"}_DE.zip`};
        return freshPair(zip(cap()))(url);
    });
    assert.equal(status(await h.input(h.create({staleAllow:false}))), "WARNING");
});

test("unknown area filter does not become an accidental national query", async t => {
    const h = harness(t, freshPair(zip(cap())));
    const r = await h.input(h.create({warncells:"",areaNameMatch:true,extraAreaNames:""}));
    assert.equal(status(r),"ERROR");
    assert.equal(h.calls.length,0);
});

test("closing node while download is pending suppresses output", async t => {
    let release, started;
    const gate = new Promise(resolve=>{release=resolve;});
    const ready = new Promise(resolve=>{started=resolve;});
    const h = harness(t, async url => {started(); await gate; return freshPair(zip(cap()))(url);});
    const n = h.create();
    const pending = h.input(n);
    await ready;
    n.handlers.close();
    release();
    const result = await pending;
    assert.equal(result.out, undefined);
});
