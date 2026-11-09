const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { createSyncController } = require("../public/syncController");
const { createSyncStore } = require("../server/syncStatus");

function controller(fetch, loadData = async () => {}, now = () => Date.now()) {
    const states = [];
    const timers = new Set();
    const sync = createSyncController({ fetch, loadData, now, onState: state => states.push(state),
        setTimer: callback => { const tick = () => callback(); timers.add(tick); return tick; }, clearTimer: id => timers.delete(id) });
    return { sync, states, timers };
}
const response = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

test("reading sync status never triggers an update", async () => {
    const calls = [];
    const c = controller(async url => { calls.push(url); return response(200, { lastSuccessfulSync: "2026-11-08T20:00:00Z" }); });
    await c.sync.refreshStatus();
    assert.deepEqual(calls, ["/sync-status"]);
    assert.equal(c.states.at(-1).lastSuccessfulSync, "2026-11-08T20:00:00Z");
});

test("explicit sync reloads saved data and records completion", async () => {
    let reloads = 0;
    const c = controller(async url => {
        assert.equal(url, "/update");
        return response(200, { addedActivities: 2, lastSuccessfulSync: "2026-11-08T21:00:00Z" });
    }, async () => reloads++);
    await c.sync.run();
    assert.equal(reloads, 1);
    assert.equal(c.states.at(-1).busy, false);
    assert.equal(c.states.at(-1).lastSuccessfulSync, "2026-11-08T21:00:00Z");
    assert.match(c.states.at(-1).message, /2 activities added/);
    assert.equal(c.timers.size, 0);
});

test("duplicate clicks send one update and progress polling is read-only", async () => {
    let finish;
    let updates = 0;
    const c = controller(async url => {
        if (url === "/sync-status") return response(200, { progress: { phase: "downloading", completed: 1, total: 3 } });
        updates++;
        return new Promise(resolve => { finish = resolve; });
    });
    const running = c.sync.run();
    await c.sync.run();
    await [...c.timers][0]();
    assert.match(c.states.at(-1).message, /1 of 3/);
    assert.equal(updates, 1);
    finish(response(200, { addedActivities: 3 }));
    await running;
    assert.equal(c.timers.size, 0);
});

test("401 requests connection and 429 stays rate-limited without retry", async () => {
    for (const code of [401, 429]) {
        let updates = 0;
        const c = controller(async () => { updates++; return response(code, {}); });
        await c.sync.run();
        assert.equal(updates, 1);
        assert.equal(c.states.at(-1).connectionRequired, code === 401);
        assert.equal(c.states.at(-1).busy, false);
        assert.equal(c.states.at(-1).lastSuccessfulSync, null);
        assert.match(c.states.at(-1).message, code === 401 ? /Connect Strava/ : /rate limit/);
    }
});

test("network failure releases the button and does not overwrite successful time", async () => {
    const c = controller(async url => {
        if (url === "/sync-status") return response(200, { lastSuccessfulSync: "2026-11-08T20:00:00Z" });
        throw new Error("offline");
    });
    await c.sync.refreshStatus();
    await c.sync.run();
    assert.equal(c.states.at(-1).busy, false);
    assert.equal(c.states.at(-1).lastSuccessfulSync, "2026-11-08T20:00:00Z");
    assert.equal(c.timers.size, 0);
});

test("sync history survives a new store instance and keeps prior events", async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "graph-sync-"));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const first = createSyncStore(root);
    assert.deepEqual(await first.readSyncStatus(), { lastSuccessfulSync: null });
    const result = await first.recordSyncSuccess({ addedActivities: 2 });
    assert.equal((await createSyncStore(root).readSyncStatus()).lastSuccessfulSync, result.lastSuccessfulSync);
    await first.recordSyncSuccess({ addedActivities: 0 });
    assert.equal((await fs.readdir(path.join(root, "data/sync-history"))).length, 2);
});

test("activity sync snapshots preserve the exact previous source bytes", async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "graph-sync-"));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const source = '[\n {"id": 11}\n]\n';
    await fs.writeFile(path.join(root, "strava-data.json"), source);
    await createSyncStore(root).saveSyncedActivities([{ id: 22 }, { id: 11 }]);
    const directory = path.join(root, "data/activity-sync-snapshots");
    const names = await fs.readdir(directory);
    assert.equal(await fs.readFile(path.join(directory, names[0]), "utf8"), source);
    assert.deepEqual(JSON.parse(await fs.readFile(path.join(root, "strava-data.json"))), [{ id: 22 }, { id: 11 }]);
});

test("a bounded batch exposes Resume Sync and keeps the previous successful time", async () => {
    const completedAt = "2026-11-08T20:00:00Z";
    const c = controller(async url => url === "/sync-status"
        ? response(200, { lastSuccessfulSync: completedAt, pendingSync: { phase: "listing", discovered: 200 } })
        : response(200, { pending: true, addedActivities: 0, lastSuccessfulSync: completedAt, resume: { phase: "listing", discovered: 400 } }));
    await c.sync.refreshStatus();
    assert.equal(c.states.at(-1).pendingSync.discovered, 200);
    await c.sync.run();
    assert.equal(c.states.at(-1).pendingSync.discovered, 400);
    assert.equal(c.states.at(-1).lastSuccessfulSync, completedAt);
    assert.equal(c.states.at(-1).busy, false);
    assert.match(c.states.at(-1).message, /Resume Sync/);
});

test("completion clears resume state and 429 retains it with a known reset time", async () => {
    const c = controller(async () => response(429, { resume: {
        phase: "listing", discovered: 200, retryAt: "2026-11-10T00:00:00Z",
    } }));
    await c.sync.run();
    assert.equal(c.states.at(-1).pendingSync.discovered, 200);
    assert.match(c.states.at(-1).message, /Resume after/);
    assert.equal(c.states.at(-1).connectionRequired, false);
});

test("a late status poll cannot restore stale Resume state after completion", async () => {
    let finishUpdate, finishStatus;
    const c = controller(async url => new Promise(resolve => {
        if (url === "/update") finishUpdate = resolve;
        else finishStatus = resolve;
    }));
    const running = c.sync.run();
    const polling = [...c.timers][0]();
    finishUpdate(response(200, { pending: false, addedActivities: 1, lastSuccessfulSync: "2026-11-09T12:00:00Z" }));
    await running;
    finishStatus(response(200, { pendingSync: { phase: "listing" }, lastSuccessfulSync: null }));
    await polling;
    assert.equal(c.states.at(-1).pendingSync, null);
    assert.equal(c.states.at(-1).lastSuccessfulSync, "2026-11-09T12:00:00Z");
});

test("sync import failure is separate from a successful Strava result", async () => {
    const c = controller(async () => response(200, { pending: false, addedActivities: 2,
        lastSuccessfulSync: "2026-11-09T12:00:00Z", activityImport: { phase: "failed", message: "Retry import" } }));
    await c.sync.run();
    assert.equal(c.states.at(-1).lastSuccessfulSync, "2026-11-09T12:00:00Z");
    assert.equal(c.states.at(-1).activityImport.phase, "failed");
    assert.match(c.states.at(-1).message, /Sync complete/);
});

test("import-only retry calls only the local import endpoint and reloads saved data", async () => {
    const calls = [];
    let reloads = 0;
    const c = controller(async (url, options) => {
        calls.push(url);
        assert.equal(options.method, "POST");
        return response(200, { activityImport: { phase: "current", added_activities: 94 } });
    }, async () => reloads++);
    await c.sync.runImport();
    assert.deepEqual(calls, ["/import-activities"]);
    assert.equal(reloads, 1);
    assert.equal(c.states.at(-1).importBusy, false);
    assert.equal(c.states.at(-1).activityImport.phase, "current");
});

test("a disconnected import retry remains retryable without triggering sync", async () => {
    const c = controller(async url => { assert.equal(url, "/import-activities"); throw new Error("offline"); });
    await c.sync.runImport();
    assert.equal(c.states.at(-1).importBusy, false);
    assert.equal(c.states.at(-1).activityImport.phase, "failed");
    assert.equal(c.states.at(-1).connectionRequired, false);
});

test("weather background polling refreshes charts on completion and stops its timer", async () => {
    let reloads = 0, finished = false;
    const calls = [];
    const c = controller(async url => {
        calls.push(url);
        if (url === "/process-weather") return response(202, { weatherStatus: { phase: "running" } });
        assert.equal(url, "/sync-status");
        return response(200, { weatherStatus: { phase: finished ? "pending" : "running", pending: 10 } });
    }, async () => reloads++);
    await c.sync.runWeather();
    assert.equal(c.timers.size, 1);
    finished = true;
    await [...c.timers][0]();
    assert.equal(c.timers.size, 0);
    assert.equal(reloads, 1);
    assert.equal(c.states.at(-1).weatherStatus.phase, "pending");
    assert.deepEqual(calls, ["/process-weather", "/sync-status"]);
});

test("weather errors stay separate and weather retry never starts Strava", async () => {
    const c = controller(async url => {
        assert.equal(url, "/process-weather");
        return response(503, { weatherStatus: { phase: "failed", message: "Provider unavailable" } });
    });
    await c.sync.runWeather();
    assert.equal(c.states.at(-1).weatherStatus.phase, "failed");
    assert.equal(c.states.at(-1).connectionRequired, false);
    assert.equal(c.states.at(-1).weatherStarting, false);
    assert.equal(c.timers.size, 0);
});

test("automatic weather polling continues after the Sync request finishes", async () => {
    let reloads = 0;
    const c = controller(async url => url === "/update"
        ? response(200, { pending: false, addedActivities: 1, weatherStatus: { phase: "running" } })
        : response(200, { weatherStatus: { phase: "current", pending: 0 } }), async () => reloads++);
    await c.sync.run();
    assert.equal(c.states.at(-1).busy, false);
    assert.equal(c.timers.size, 1);
    await [...c.timers][0]();
    assert.equal(c.timers.size, 0);
    assert.equal(reloads, 2);
});

test("polling follows weather into analysis, blocks duplicate operations, and refreshes both completions", async () => {
    let reloads = 0, phase = "weather";
    const c = controller(async url => {
        assert.equal(url, "/sync-status");
        return response(200, { weatherStatus: { phase: phase === "weather" ? "running" : "current" },
            analysisStatus: { phase: phase === "weather" ? "pending" : phase === "analysis" ? "running" : "blocked", blocked: [11] } });
    }, async () => reloads++);
    await c.sync.refreshStatus();
    phase = "analysis";
    await [...c.timers][0]();
    assert.equal(c.timers.size, 1);
    await c.sync.run();
    await c.sync.runImport();
    await c.sync.runWeather();
    await c.sync.runAnalysis();
    phase = "done";
    await [...c.timers][0]();
    assert.equal(c.timers.size, 0);
    assert.equal(reloads, 2);
    assert.equal(c.states.at(-1).analysisStatus.phase, "blocked");
});

test("analysis-only retry invokes only its local endpoint and retains other stage status", async () => {
    const c = controller(async (url, options) => {
        assert.equal(url, "/process-analysis");
        assert.equal(options.method, "POST");
        return response(202, { analysisStatus: { phase: "running" } });
    });
    await c.sync.runAnalysis();
    assert.equal(c.states.at(-1).analysisStatus.phase, "running");
    assert.equal(c.states.at(-1).analysisStarting, false);
    assert.equal(c.states.at(-1).connectionRequired, false);
    assert.equal(c.timers.size, 1);
});


test("saved rate-limit countdown survives page reload and expires locally without API calls", async () => {
    let clock = Date.parse("2026-11-09T12:00:00Z"), calls = 0;
    const c = controller(async url => {
        calls++;
        assert.equal(url, "/sync-status");
        return response(200, { pendingSync: { pauseReason: "rate_limit", retryAt: "2026-11-09T12:02:00Z" } });
    }, async () => {}, () => clock);
    await c.sync.refreshStatus();
    assert.equal(c.states.at(-1).resumeWaiting, true);
    assert.match(c.states.at(-1).resumeMessage, /2m 0s remaining/);
    await c.sync.run();
    assert.equal(calls, 1);
    clock += 61000;
    await [...c.timers][0]();
    assert.match(c.states.at(-1).resumeMessage, /0m 59s remaining/);
    clock += 59000;
    await [...c.timers][0]();
    assert.equal(c.states.at(-1).resumeWaiting, false);
    assert.match(c.states.at(-1).resumeMessage, /reset reached/);
    assert.equal(c.timers.size, 0);
    assert.equal(calls, 1);
});

test("batch pauses are immediately resumable and unknown rate-limit resets are explicit", async () => {
    for (const pauseReason of ["batch_limit", "rate_limit"]) {
        const c = controller(async () => response(200, { pendingSync: { pauseReason } }));
        await c.sync.refreshStatus();
        assert.equal(c.states.at(-1).resumeWaiting, false);
        assert.equal(c.timers.size, 0);
        assert.match(c.states.at(-1).resumeMessage, pauseReason === "batch_limit" ? /resume now/ : /did not provide a reset time/);
    }
});

test("one button chooses saved local recovery before Strava, including during cooldown", async () => {
    const fixtures = [
        { activityImport: { phase: "failed" }, endpoint: "/import-activities", kind: "import", label: "Retry Import" },
        { activityImport: { phase: "pending" }, endpoint: "/import-activities", kind: "import", label: "Continue Import" },
        { activityImport: { phase: "current" }, weatherStatus: { phase: "failed" }, endpoint: "/process-weather", kind: "weather", label: "Retry Weather" },
        { activityImport: { phase: "current" }, weatherStatus: { phase: "pending" }, endpoint: "/process-weather", kind: "weather", label: "Continue Weather" },
        { activityImport: { phase: "current" }, weatherStatus: { phase: "current" }, analysisStatus: { phase: "failed" }, endpoint: "/process-analysis", kind: "analysis", label: "Retry Analysis" },
        { activityImport: { phase: "current" }, weatherStatus: { phase: "current" }, analysisStatus: { phase: "pending" }, endpoint: "/process-analysis", kind: "analysis", label: "Continue Analysis" },
    ];
    for (const fixture of fixtures) {
        const calls = [];
        const c = controller(async url => {
            calls.push(url);
            if (url === "/sync-status") return response(200, { ...fixture, pendingSync: { pauseReason: "rate_limit", retryAt: "2099-01-01T00:00:00Z" } });
            assert.equal(url, fixture.endpoint);
            return response(200, { activityImport: { phase: "current" }, weatherStatus: { phase: "current" }, analysisStatus: { phase: "current" } });
        });
        await c.sync.refreshStatus();
        assert.equal(c.states.at(-1).action.kind, fixture.kind);
        assert.equal(c.states.at(-1).action.label, fixture.label);
        assert.equal(Boolean(c.states.at(-1).action.disabled), false);
        await c.sync.continueWork();
        assert.deepEqual(calls, ["/sync-status", fixture.endpoint]);
        assert.equal(c.states.at(-1).action.kind, "sync");
        assert.equal(c.states.at(-1).action.disabled, true);
    }
});

test("one button exposes connection, resume, busy and new-sync actions", async () => {
    const c = controller(async url => response(url === "/update" ? 401 : 200, {}));
    await c.sync.refreshStatus();
    assert.equal(c.states.at(-1).action.label, "Sync Strava");
    await c.sync.continueWork();
    assert.equal(c.states.at(-1).action.kind, "connect");
    await c.sync.continueWork(); // A connect action never invokes an API sync.
    const running = controller(async () => response(200, { weatherStatus: { phase: "running" } }));
    await running.sync.refreshStatus();
    assert.equal(running.states.at(-1).action.disabled, true);
    assert.equal(running.states.at(-1).action.label, "Processing Weather…");
    const paused = controller(async () => response(200, { pendingSync: { pauseReason: "batch_limit" } }));
    await paused.sync.refreshStatus();
    assert.equal(paused.states.at(-1).action.label, "Resume Sync");
    assert.equal(paused.states.at(-1).action.disabled, false);
});

test("an import-only running snapshot keeps polling until the button and saved data catch up", async () => {
    let finished = false, reloads = 0;
    const calls = [];
    const c = controller(async url => {
        calls.push(url);
        assert.equal(url, "/sync-status");
        return response(200, { activityImport: { phase: finished ? "current" : "running" },
            weatherStatus: { phase: "current" }, analysisStatus: { phase: "current" } });
    }, async () => reloads++);
    await c.sync.refreshStatus();
    assert.equal(c.states.at(-1).action.label, "Importing…");
    assert.equal(c.timers.size, 1);
    finished = true;
    await [...c.timers][0]();
    assert.equal(c.states.at(-1).action.label, "Sync Strava");
    assert.equal(c.timers.size, 0);
    assert.equal(reloads, 1);
    assert.deepEqual(calls, ["/sync-status", "/sync-status"]);
});

test("weather coverage refreshes during processing every five seconds and again at completion", async () => {
    let clock = 0, reloads = 0, finished = false;
    const calls = [];
    const c = controller(async url => {
        calls.push(url);
        assert.equal(url, "/sync-status");
        return response(200, { activityImport: { phase: "current" }, weatherStatus: { phase: finished ? "current" : "running" } });
    }, async () => reloads++, () => clock);
    await c.sync.refreshStatus();
    assert.equal(reloads, 0);
    for (clock = 1000; clock <= 11000; clock += 1000) await [...c.timers][0]();
    assert.equal(reloads, 2);
    finished = true;
    await [...c.timers][0]();
    assert.equal(reloads, 3);
    assert.equal(c.timers.size, 0);
    assert(calls.every(url => url === "/sync-status"));
});

test("a page opened during server-side sync continues observing it through completion", async () => {
    let finished = false, reloads = 0;
    const c = controller(async () => response(200, { inProgress: !finished,
        progress: finished ? null : { phase: "importing" }, activityImport: { phase: "current" },
        weatherStatus: { phase: "current" }, analysisStatus: { phase: "current" } }), async () => reloads++);
    await c.sync.refreshStatus();
    assert.equal(c.states.at(-1).action.label, "Importing…");
    assert.equal(c.timers.size, 1);
    finished = true;
    await [...c.timers][0]();
    assert.equal(c.states.at(-1).action.disabled, false);
    assert.equal(c.timers.size, 0);
    assert.equal(reloads, 1);
});
