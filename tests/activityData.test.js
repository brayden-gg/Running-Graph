const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const vm = require("vm");
const { prepareActivityData } = require("../public/activityData");

const race = { id: 11, type: "Run", workout_type: 1 };
const recovered = { activity_id: 11, status: "unverified", payload: { equivalent_times: { "1 mile": 300 } } };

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

function serverHarness(readAnalysis) {
    const routes = {};
    const app = { listen() {}, use() {}, get(p, fn) { routes[p] = fn; }, post(p, fn) { routes[p] = fn; } };
    const express = () => app;
    express.static = express.json = () => () => {};
    let writes = 0;
    const fakeFs = { readFileSync: () => "{}", promises: {
        readFile: async name => JSON.stringify(name === "strava-data.json" ? [race] : []),
        writeFile: async () => { writes++; },
    } };
    const dependencies = {
        express, fs: fakeFs, "node-fetch": () => { throw new Error("Unexpected network request"); },
        dotenv: { config() {} }, "./server/analysisStore": { readAnalysis },
    };
    vm.runInNewContext(fs.readFileSync(require.resolve("../index.js"), "utf8"), {
        require: name => dependencies[name], process: { env: {} }, console: { log() {}, error() {} },
    });
    const response = { code: 200, status(code) { this.code = code; return this; }, json(body) { this.body = body; } };
    return { routes, response, writes: () => writes };
}

test("getData supplies ID-linked data without the positional analysis array", async () => {
    const h = serverHarness(async () => ({ analysisByActivityId: { 11: recovered }, analysisInfo: { unverified: 1 } }));
    await h.routes["/getData"]({}, h.response);
    assert.equal(h.response.code, 200);
    assert.equal(h.response.body.analysisByActivityId[11], recovered);
    assert.equal(h.response.body.equiv, undefined);
});

test("database failure preserves activities without positional fallback", async () => {
    const h = serverHarness(async () => { throw new Error("Missing database"); });
    await h.routes["/getData"]({}, h.response);
    assert.equal(h.response.body.strava[0].id, 11);
    assert(h.response.body.analysisInfo.warning);
    assert.equal(Object.keys(h.response.body.analysisByActivityId).length, 0);
});

test("legacy analysis write endpoint cannot modify files", async () => {
    const h = serverHarness(async () => ({}));
    await h.routes["/updateRaceAnalysis"]({ body: { data: [recovered.payload] } }, h.response);
    assert.equal(h.response.code, 409);
    assert.equal(h.writes(), 0);
});
