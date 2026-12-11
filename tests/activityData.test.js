const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const vm = require("vm");
const { prepareActivityData } = require("../public/activityData");

const race = { id: 11, type: "Run", workout_type: 1, start_date: new Date(100000).toISOString() };
const recovered = { activity_id: 11, status: "unverified", payload: { equivalent_times: { "1 mile": 300 } } };
const weatherRecord = { activity_id: 11, status: "available", provider: "open-meteo-era5", payload: {
    time: 1593745200, temperature: 74.3, apparentTemperature: 77.7, humidity: 0.82, windSpeed: 9,
    units: { temperature: "fahrenheit", apparentTemperature: "fahrenheit", humidity: "fraction", windSpeed: "mph" },
} };

test("ID lookup remains correct when activities reorder", () => {
    for (const activities of [[race, { id: 22, type: "Run" }], [{ id: 22, type: "Run" }, race]]) {
        const data = prepareActivityData({ strava: activities, analysisByActivityId: { 11: recovered } });
        assert.equal(data.strava.find(a => a.id === 11).race_analysis, recovered.payload);
        assert.equal(data.strava.find(a => a.id === 22).race_analysis, undefined);
    }
});

test("legacy positional data and embedded analysis cannot leak onto easy runs or workouts", () => {
    const data = prepareActivityData({
        strava: [{ id: 22, type: "Run", race_analysis: recovered.payload }, { id: 33, type: "Run", workout_type: 3 }, race],
        equiv: [recovered.payload, recovered.payload, recovered.payload],
        analysisByActivityId: { 22: { ...recovered, activity_id: 22 }, 33: { ...recovered, activity_id: 33 } },
    });
    assert(data.strava.every(a => a.race_analysis === undefined));
});

test("missing or mismatched ID results stay missing", () => {
    assert.equal(prepareActivityData({ strava: [race] }).strava[0].analysis_status, "missing");
    assert.equal(prepareActivityData({ strava: [race], analysisByActivityId: { 11: { ...recovered, activity_id: 99 } } }).strava[0].race_analysis, undefined);
});

test("analysis-dependent metrics skip activities without recovered analysis", () => {
    const context = vm.createContext({});
    vm.runInContext(fs.readFileSync(require.resolve("../public/time.js"), "utf8") + "\n" +
        fs.readFileSync(require.resolve("../public/units.js"), "utf8") + "\nthis.metrics = units;", context);
    for (const key of ["toFlat", "to60", "toFlat_and_to60"]) {
        assert.equal(context.metrics[key].generate({ id: 22 }), undefined);
    }
});

test("weather follows activity ID through reordering and never uses the legacy array", () => {
    for (const activities of [[race, { id: 22 }], [{ id: 22 }, race]]) {
        const data = prepareActivityData({ strava: activities, weatherByActivityId: { 11: weatherRecord }, weather: [weatherRecord.payload, weatherRecord.payload] });
        assert.equal(data.strava.find(a => a.id === 11).weather.temperature, 74.3);
        assert(data.strava.find(a => a.id === 22).weather.error);
        assert.equal(data.strava.find(a => a.id === 22).weather.temperature, undefined);
    }
});

test("missing, stale, malformed and mismatched weather cannot enter charts as valid values", () => {
    for (const record of [undefined, { ...weatherRecord, activity_id: 99 }, { ...weatherRecord, status: "stale" },
        { ...weatherRecord, payload: { ...weatherRecord.payload, temperature: null } },
        { ...weatherRecord, payload: { ...weatherRecord.payload, humidity: 82 } },
        { ...weatherRecord, payload: { ...weatherRecord.payload, units: { temperature: "celsius" } } }]) {
        const data = prepareActivityData({ strava: [race], weatherByActivityId: { 11: record } });
        assert(data.strava[0].weather.error);
        assert.equal(data.strava[0].weather.temperature, undefined);
    }
});

test("chart detail clicks show the local preview and handle missing weather", async () => {
    const nodes = { graph: { getContext: () => ({}) }, widget: {}, "weather-status": {} };
    const context = vm.createContext({
        scoringDetailsMarkup: require("../public/statePoints").scoringDetailsMarkup,
        previewEscape: require("../public/activityPreview").previewEscape,
        activityPreviewMarkup: require("../public/activityPreview").activityPreviewMarkup, mountActivityPreview: () => () => {},
        console: { log() {} }, document: { getElementById: id => nodes[id] },
        calcPace: (meters, seconds) => seconds / (meters / 1609.34),
        points: [], graph: undefined, filterTextInc: { value: "." }, filterTextExc: { value: "a^" },
        xAxis: { value: "date" }, yAxis: { value: "date" }, activityType: { value: "Run" },
        enableTrendLine: { value: "off" }, xLabel: "date", yLabel: "date",
        units: { date: { generate: run => run.id, display: String, title: "Date" } },
        xMetric: { generate: run => run.id, display: String, title: "Date" },
        yMetric: { generate: run => run.id, display: String, title: "Date" },
        Chart: class {
            constructor(ctx, config) { this.config = config; this.options = config.options; this.scales = { "x-axis-1": { min: 0, max: 100 } }; }
            destroy() {}
            getElementAtEvent(event) { return [{ _chart: this, _datasetIndex: 0, _index: event.index }]; }
        },
    });
    const source = fs.readFileSync(require.resolve("../public/script.js"), "utf8");
    vm.runInContext(source.slice(source.indexOf("function makeChart(data)"), source.indexOf("function calcPace(")) + "\nthis.render = makeChart;", context);
    const data = prepareActivityData({ strava: [
        { id: 11, name: "Located run", type: "Run" }, { id: 22, name: "No location", type: "Run", description: "<b>Keep this text</b>", splits_standard: [{ distance: 1609.34, moving_time: 360, elapsed_time: 360 }, { distance: 1609.34, moving_time: 370, elapsed_time: 370 }] },
    ], weatherByActivityId: { 11: weatherRecord } });
    context.render(data);
    await nodes.graph.onclick({ index: 0 });
    assert(nodes.widget.innerHTML.includes('class="activity-preview"'));
    assert(!nodes.widget.innerHTML.includes("<iframe"));
    assert(nodes.widget.innerHTML.includes("74&#176;F"));
    assert.equal(nodes["weather-status"].textContent, "");
    assert.equal(nodes["weather-status"].hidden, true);
    await nodes.graph.onclick({ index: 1 });
    assert(nodes.widget.innerHTML.includes("No saved route or photos"));
    assert(nodes.widget.innerHTML.includes("&lt;b&gt;Keep this text&lt;/b&gt;"));
    assert(nodes.widget.innerHTML.includes("Lap 2"));
    assert(nodes["weather-status"].textContent.includes("not been fetched"));
});

function serverHarness(readAnalysis, options = {}) {
    const routes = {};
    const app = { listen() {}, use() {}, get(p, fn) { routes[p] = fn; }, post(p, fn) { routes[p] = fn; } };
    const express = () => app;
    express.static = express.json = () => () => {};
    let writes = 0;
    let imports = 0;
    let weatherStarts = 0;
    let checkpoint = null;
    let savedActivities = [race];
    const receipts = new Map();
    const fakeFs = { readFileSync: () => JSON.stringify(options.config || {}), promises: {
        readFile: async name => JSON.stringify(name === "strava-data.json" ? [race] : []),
        writeFile: async () => { writes++; },
    } };
    const dependencies = {
        express, fs: fakeFs, "node-fetch": options.fetch || (() => { throw new Error("Unexpected network request"); }),
        dotenv: { config() {} }, "./server/geographyStore": { updateLocation: options.updateLocation || (async () => ({})) }, "./server/analysisStore": { readAnalysis, previewAnalysis: options.previewAnalysis },
        "./server/syncStatus": {
            readSyncStatus: async () => ({ lastSuccessfulSync: null }),
            recordSyncSuccess: options.recordSyncSuccess || (async () => ({})),
            saveSyncedActivities: options.saveSyncedActivities || (async activities => { savedActivities = activities; writes++; }),
            readActivities: async () => savedActivities,
            loadSyncCheckpoint: async () => checkpoint,
            saveSyncCheckpoint: async state => (checkpoint = { ...state, revision: state.revision + 1 }),
            readSyncReceipt: async (runId, id) => receipts.get(id) || null,
            saveSyncReceipt: async (runId, activity) => { receipts.set(activity.id, activity); },
        },
        "./server/stravaSync": require("../server/stravaSync"),
        "./server/activityImport": {
            isRunning: () => false,
            status: options.importStatus || (async () => ({ phase: "current", imported_activities: 1 })),
            run: async () => { imports++; return options.importActivities ? options.importActivities() : { phase: "current", imported_activities: 1, added_activities: 0 }; },
        },
        "./server/analysisProcessor": {
            isRunning: () => false, status: async () => ({ phase: "current", cached: 1, pending: 0, blocked: [] }),
            start: options.analysisStart || (async () => ({ phase: "current", cached: 1, pending: 0, blocked: [] })),
        },
        "./server/weatherProcessor": {
            onComplete() {},
            isRunning: () => false, status: async () => ({ phase: "current", cached: { available: 1 } }),
            start: async settings => { weatherStarts++; return options.weatherStart ? options.weatherStart(settings) : { phase: "current", cached: { available: 1 } }; },
        },
    };
    vm.runInNewContext(fs.readFileSync(require.resolve("../index.js"), "utf8"), {
        require: name => dependencies[name], process: { env: {} }, console: { log() {}, error() {} },
    });
    const response = { code: 200, set() { return this; }, status(code) { this.code = code; return this; }, json(body) { this.body = body; } };
    return { routes, response, writes: () => writes, imports: () => imports, weatherStarts: () => weatherStarts };
}

test("getData supplies ID-linked data without positional analysis or weather arrays", async () => {
    const h = serverHarness(async () => ({ analysisByActivityId: { 11: recovered }, analysisInfo: { unverified: 1 }, weatherByActivityId: { 11: weatherRecord } }));
    await h.routes["/getData"]({}, h.response);
    assert.equal(h.response.code, 200);
    assert.equal(h.response.body.analysisByActivityId[11], recovered);
    assert.equal(h.response.body.equiv, undefined);
    assert.equal(h.response.body.weather, undefined);
    assert.equal(h.response.body.weatherByActivityId[11], weatherRecord);
});

test("database failure preserves activities without positional fallback", async () => {
    const h = serverHarness(async () => { throw new Error("Missing database"); });
    await h.routes["/getData"]({}, h.response);
    assert.equal(h.response.body.strava[0].id, 11);
    assert(h.response.body.analysisInfo.warning);
    assert.equal(Object.keys(h.response.body.analysisByActivityId).length, 0);
    assert(h.response.body.weatherInfo.warning);
    assert.equal(Object.keys(h.response.body.weatherByActivityId).length, 0);
});

test("legacy analysis write endpoint cannot modify files", async () => {
    const h = serverHarness(async () => ({}));
    await h.routes["/updateRaceAnalysis"]({ body: { data: [recovered.payload] } }, h.response);
    assert.equal(h.response.code, 409);
    assert.equal(h.writes(), 0);
    assert.equal(h.imports(), 0);
});

test("retired coordinate and positional repair routes cannot fetch or modify data", async () => {
    const h = serverHarness(async () => ({}));
    for (const route of ["/weather/:loc", "/delete/:until", "/reloadAtIndex/:index/:runId", "/runCalc/:query"]) {
        await h.routes[route]({}, h.response);
        assert([409, 410].includes(h.response.code));
    }
    assert.equal(h.writes(), 0);
});

test("hypothetical hill previews validate inputs and use the local backend", async () => {
    let previews = 0;
    const h = serverHarness(async () => ({}), { previewAnalysis: async (id, hills) => {
        previews++;
        assert.equal(id, 11); assert.equal(hills, 100);
        return { activity_id: id, payload: { toHilly: 1234 } };
    } });
    await h.routes["/analysis/:id/hills/:hills"]({ params: { id: "11", hills: "100" } }, h.response);
    assert.equal(h.response.body.payload.toHilly, 1234);
    for (const params of [{ id: "bad", hills: "100" }, { id: "11", hills: "-1" }, { id: "11", hills: "Infinity" }]) {
        await h.routes["/analysis/:id/hills/:hills"]({ params }, h.response);
        assert.equal(h.response.code, 400);
    }
    assert.equal(previews, 1);
    assert.equal(h.writes(), 0);
});

test("read-only sync status performs no Strava requests or writes", async () => {
    const h = serverHarness(async () => ({}));
    await h.routes["/sync-status"]({}, h.response);
    assert.equal(h.response.body.lastSuccessfulSync, null);
    assert.equal(h.response.body.inProgress, false);
    assert.equal(h.writes(), 0);
});

test("partial rate-limited sync saves valid progress and never records a successful time", async () => {
    let successes = 0;
    const saved = [];
    const replies = [
        { status: 200, body: [{ id: 33, start_date: new Date(300000).toISOString() }, { id: 22, start_date: new Date(200000).toISOString() }, { id: 11 }] },
        { status: 200, body: { id: 22, start_date: new Date(200000).toISOString() } },
        { status: 429, body: { message: "Rate Limit Exceeded", errors: [{ field: "overall rate limit" }] } },
    ];
    const h = serverHarness(async () => ({}), {
        fetch: async () => { const reply = replies.shift(); return { ok: reply.status === 200, status: reply.status, json: async () => reply.body }; },
        recordSyncSuccess: async () => { successes++; },
        saveSyncedActivities: async activities => saved.push(activities),
    });
    await h.routes["/update"]({}, h.response);
    assert.equal(h.response.code, 429);
    assert.equal(successes, 0);
    assert.equal(h.imports(), 1);
    assert.equal(h.response.body.activityImport.phase, "current");
    assert.equal(saved.length, 1);
    assert.deepEqual(Array.from(saved[0], a => a.id), [22, 11]);
    await h.routes["/sync-status"]({}, h.response);
    assert.equal(h.response.body.inProgress, false);
});

test("completed sync records successful time, including an already up-to-date result", async () => {
    let recorded;
    const h = serverHarness(async () => ({}), {
        fetch: async () => ({ ok: true, status: 200, json: async () => [{ id: 11 }] }),
        recordSyncSuccess: async details => { recorded = details; return { lastSuccessfulSync: "2026-11-08T20:00:00Z" }; },
    });
    await h.routes["/update"]({}, h.response);
    assert.equal(recorded.addedActivities, 0);
    assert.equal(h.response.body.lastSuccessfulSync, "2026-11-08T20:00:00Z");
    assert.equal(h.writes(), 0);
});

test("completed Strava sync and failed import are reported separately", async () => {
    const h = serverHarness(async () => ({}), {
        fetch: async () => ({ ok: true, status: 200, json: async () => [{ id: 11 }] }),
        recordSyncSuccess: async () => ({ lastSuccessfulSync: "2026-11-09T12:00:00Z" }),
        importActivities: async () => { throw new Error("SQLite locked"); },
    });
    await h.routes["/update"]({}, h.response);
    assert.equal(h.response.code, 200);
    assert.equal(h.response.body.lastSuccessfulSync, "2026-11-09T12:00:00Z");
    assert.equal(h.response.body.activityImport.phase, "failed");
    assert.equal(h.response.body.pending, false);
    assert.equal(h.weatherStarts(), 0);
});

test("independent import retry never calls Strava or rewrites the activity JSON", async () => {
    const h = serverHarness(async () => ({}));
    await h.routes["/import-activities"]({}, h.response);
    assert.equal(h.response.code, 200);
    assert.equal(h.imports(), 1);
    assert.equal(h.writes(), 0);
    assert.equal(h.response.body.activityImport.phase, "current");
    assert.equal(h.weatherStarts(), 1);
});

test("successful import starts automatic weather independently of Strava outcome", async () => {
    const h = serverHarness(async () => ({}), {
        fetch: async () => ({ ok: false, status: 429, json: async () => ({ message: "Rate Limit Exceeded" }) }),
        weatherStart: async settings => { assert.equal(settings.automatic, true); return { phase: "running" }; },
    });
    await h.routes["/update"]({}, h.response);
    assert.equal(h.response.code, 429);
    assert.equal(h.response.body.weatherStatus.phase, "running");
    assert.equal(h.imports(), 1);
    assert.equal(h.weatherStarts(), 1);
});

test("weather-only continuation makes no Strava request or activity import", async () => {
    const h = serverHarness(async () => ({}), { weatherStart: async () => ({ phase: "running" }) });
    await h.routes["/process-weather"]({}, h.response);
    assert.equal(h.response.code, 202);
    assert.equal(h.weatherStarts(), 1);
    assert.equal(h.imports(), 0);
    assert.equal(h.writes(), 0);
});

test("analysis follows a current weather cache and independent retry makes no import or Strava calls", async () => {
    let starts = 0;
    const h = serverHarness(async () => ({}), { analysisStart: async () => { starts++; return { phase: "running" }; } });
    await h.routes["/import-activities"]({}, h.response);
    assert.equal(starts, 1);
    assert.equal(h.response.body.analysisStatus.phase, "running");
    await h.routes["/process-analysis"]({}, h.response);
    assert.equal(h.response.code, 202);
    assert.equal(starts, 2);
    assert.equal(h.imports(), 1);
    assert.equal(h.writes(), 0);
});

test("unfinished weather prevents automatic analysis", async () => {
    const h = serverHarness(async () => ({}), { weatherStart: async () => ({ phase: "running" }),
        analysisStart: async () => { throw new Error("Must wait for weather"); } });
    await h.routes["/import-activities"]({}, h.response);
    assert.equal(h.response.body.analysisStatus.phase, "waiting_weather");
});

test("unexpected processing errors produce a response and release the admission lock", async () => {
    let starts = 0;
    const h = serverHarness(async () => ({}), { weatherStart: async () => {
        if (++starts === 1) throw new Error("Unexpected worker error");
        return { phase: "current" };
    } });
    await h.routes["/process-weather"]({}, h.response);
    assert.equal(h.response.code, 500);
    assert.match(h.response.body.message, /Saved data is retained/);
    h.response.code = 200;
    await h.routes["/process-weather"]({}, h.response);
    assert.equal(h.response.code, 200);
    assert.equal(starts, 2);
});

test("processing preflight cannot overlap a sync or another processing request", async () => {
    let release;
    const h = serverHarness(async () => ({}), { importStatus: () => new Promise(resolve => { release = resolve; }) });
    const pending = h.routes["/process-weather"]({}, h.response);
    const second = { code: 200, status(code) { this.code = code; return this; }, json(body) { this.body = body; } };
    await h.routes["/update"]({}, second);
    assert.equal(second.code, 409);
    second.code = 200;
    await h.routes["/process-analysis"]({}, second);
    assert.equal(second.code, 409);
    assert.equal(h.imports(), 0);
    release({ phase: "current" });
    await pending;
    assert.equal(h.weatherStarts(), 1);
});

test("browser connection metadata excludes server credentials and tokens", async () => {
    const h = serverHarness(async () => ({}), { config: { client_id: 123, client_secret: "secret", generated_token: "access", refresh_token: "refresh" },
        fetch: async () => ({ ok: true, json: async () => ({ access_token: "new-access", refresh_token: "new-refresh" }) }) });
    await h.routes["/config"]({}, h.response);
    assert.equal(h.response.body.client_id, 123);
    assert.deepEqual(Object.keys(h.response.body), ["client_id"]);
    await h.routes["/fixCode/:code"]({ params: { code: "authorization-code" } }, h.response);
    assert.equal(h.response.body.success, true);
    assert.equal(h.response.body.access_token, undefined);
    assert.equal(h.writes(), 1);
});

test("location corrections validate input and call only the local geography store", async () => {
    const saved = [];
    const h = serverHarness(async () => ({}), { updateLocation: async (id, place) => { saved.push([id, place]); return { activity_id: id, place_id: place }; } });
    await h.routes["/activity-location/:id"]({ params: { id: "11" }, body: { place_id: "US-MA" } }, h.response);
    assert.deepEqual(saved, [[11, "US-MA"]]);
    await h.routes["/activity-location/:id"]({ params: { id: "11" }, body: { place_id: null } }, h.response);
    assert.deepEqual(saved[1], [11, null]);
    await h.routes["/activity-location/:id"]({ params: { id: "bad" }, body: { place_id: "US-MA" } }, h.response);
    assert.equal(h.response.code, 400);
    assert.equal(saved.length, 2);
    assert.equal(h.imports(), 0);
    assert.equal(h.weatherStarts(), 0);
    assert.equal(h.writes(), 0);
});
