const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { createSyncStore } = require("../server/syncStatus");
const { runStravaSync, pendingStatus, rateLimitReset } = require("../server/stravaSync");

const activity = (id, time) => ({ id, start_date: new Date(time * 1000).toISOString(), name: `Run ${id}` });
async function fixture(t, remote = [activity(55, 500), activity(44, 400), activity(33, 300), activity(22, 200), activity(11, 100)]) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "graph-resume-"));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    await fs.writeFile(path.join(root, "strava-data.json"), JSON.stringify([activity(11, 100)]));
    const calls = [];
    const api = async endpoint => {
        calls.push(endpoint);
        const url = new URL(endpoint, "https://example.test/");
        if (url.pathname === "/athlete/activities") {
            const page = Number(url.searchParams.get("page"));
            const before = Number(url.searchParams.get("before"));
            return remote.filter(a => Date.parse(a.start_date) / 1000 < before).slice((page - 1) * 2, page * 2);
        }
        const result = remote.find(a => a.id === Number(url.pathname.split("/").at(-1)));
        assert(result, endpoint);
        return result;
    };
    return { root, remote, calls, api, store: () => createSyncStore(root), now: () => 1000000 };
}

test("discovery and downloads resume across repeated server restarts and one-request batches", async t => {
    const f = await fixture(t);
    let result;
    let previousPages = 0;
    for (let i = 0; i < 20; i++) {
        const before = f.calls.length;
        result = await runStravaSync({ store: f.store(), stravaGet: f.api, maxRequests: 1, now: f.now });
        assert(f.calls.length - before <= 1);
        const checkpoint = await f.store().loadSyncCheckpoint();
        assert(checkpoint.pagesProcessed >= previousPages);
        previousPages = checkpoint.pagesProcessed;
        if (!result.pending) break;
        assert.equal((await f.store().readSyncStatus()).lastSuccessfulSync, null);
    }
    assert.equal(result.pending, false);
    const saved = await f.store().readActivities();
    assert.deepEqual(saved.map(a => a.id), [55, 44, 33, 22, 11]);
    assert.equal(new Set(saved.map(a => a.id)).size, 5);
    assert.equal(pendingStatus(await f.store().loadSyncCheckpoint()), null);
    assert((await f.store().readSyncStatus()).lastSuccessfulSync);
    assert.equal(f.calls.filter(url => url.startsWith("activities/")).length, 4);
});

test("429 during discovery retains IDs/cursor and does not reauthorize or advance successful time", async t => {
    const f = await fixture(t);
    let requests = 0;
    await assert.rejects(runStravaSync({ store: f.store(), now: f.now, stravaGet: async endpoint => {
        requests++;
        if (requests === 2) throw Object.assign(new Error("Rate Limit Exceeded"), { status: 429 });
        return f.api(endpoint);
    } }), error => error.status === 429 && error.resume.discovered === 2);
    const checkpoint = await f.store().loadSyncCheckpoint();
    assert.equal(checkpoint.before, 401);
    assert.equal(checkpoint.pagesProcessed, 1);
    assert.equal((await f.store().readSyncStatus()).lastSuccessfulSync, null);
    const result = await runStravaSync({ store: f.store(), now: f.now, stravaGet: f.api });
    assert.equal(result.pending, false);
    assert.equal(f.calls.filter(url => url.includes("before=1001")).length, 1);
});

test("timestamps tied across pages do not skip or duplicate activity IDs", async t => {
    const f = await fixture(t, [55, 44, 33, 22, 66].map(id => activity(id, 500)).concat(activity(11, 100)));
    await runStravaSync({ store: f.store(), now: f.now, stravaGet: f.api });
    assert.deepEqual(new Set((await f.store().readActivities()).map(a => a.id)), new Set([11, 22, 33, 44, 55, 66]));
    assert.equal(f.calls.filter(url => url.startsWith("activities/")).length, 5);
});

test("newer uploads between batches wait for the next fixed-window sync", async t => {
    const f = await fixture(t);
    await runStravaSync({ store: f.store(), now: f.now, stravaGet: f.api, maxRequests: 1 });
    f.remote.unshift(activity(77, 1500));
    await runStravaSync({ store: f.store(), now: f.now, stravaGet: f.api });
    assert(!(await f.store().readActivities()).some(a => a.id === 77));
    await runStravaSync({ store: f.store(), now: () => 2000000, stravaGet: f.api });
    assert((await f.store().readActivities()).some(a => a.id === 77));
});

test("committed receipt survives failed source writes and is replayed without refetching", async t => {
    const f = await fixture(t, [activity(22, 200), activity(11, 100)]);
    await assert.rejects(runStravaSync({ store: { ...f.store(), saveSyncedActivities: async () => { throw new Error("disk full"); } },
        now: f.now, stravaGet: f.api }), /disk full/);
    assert.equal((await f.store().loadSyncCheckpoint()).downloaded, 1);
    assert.deepEqual((await f.store().readActivities()).map(a => a.id), [11]);
    const result = await runStravaSync({ store: f.store(), now: f.now,
        stravaGet: async () => { throw new Error("Unexpected refetch"); } });
    assert.equal(result.pending, false);
    assert.deepEqual((await f.store().readActivities()).map(a => a.id), [22, 11]);
});

test("receipt written before a checkpoint is reused after a restart", async t => {
    const f = await fixture(t, [activity(22, 200), activity(11, 100)]);
    const store = f.store();
    let fail = true;
    await assert.rejects(runStravaSync({ store: { ...store, saveSyncCheckpoint: async state => {
        if (state.downloaded === 1 && fail) { fail = false; throw new Error("checkpoint interrupted"); }
        return store.saveSyncCheckpoint(state);
    } }, now: f.now, stravaGet: f.api }), /checkpoint interrupted/);
    const result = await runStravaSync({ store: f.store(), now: f.now,
        stravaGet: async () => { throw new Error("Unexpected refetch"); } });
    assert.equal(result.pending, false);
});

test("known reset time prevents repeated failed requests before quota resets", async t => {
    const f = await fixture(t);
    await assert.rejects(runStravaSync({ store: f.store(), now: f.now,
        stravaGet: async () => { throw Object.assign(new Error("rate limit"), { status: 429, retryAt: new Date(1100000).toISOString() }); } }));
    await assert.rejects(runStravaSync({ store: f.store(), now: f.now,
        stravaGet: async () => { throw new Error("Unexpected request before reset"); } }), error => error.status === 429);
    const result = await runStravaSync({ store: f.store(), now: () => 1200000, stravaGet: f.api });
    assert.equal(result.pending, false);
});

test("bad responses and damaged checkpoints/receipts never become activity data", async t => {
    const f = await fixture(t, [activity(22, 200), activity(11, 100)]);
    await assert.rejects(runStravaSync({ store: f.store(), now: f.now, stravaGet: async endpoint =>
        endpoint.startsWith("activities/") ? { message: "Rate Limit Exceeded" } : f.api(endpoint) }), /Invalid Strava activity response/);
    assert.deepEqual((await f.store().readActivities()).map(a => a.id), [11]);
    const names = await fs.readdir(path.join(f.root, "data/strava-sync/checkpoints"));
    const latest = names.filter(name => name.endsWith(".json")).sort().at(-1);
    const filename = path.join(f.root, "data/strava-sync/checkpoints", latest);
    const record = JSON.parse(await fs.readFile(filename));
    record.state.downloaded = 100;
    await fs.writeFile(filename, JSON.stringify(record));
    await assert.rejects(f.store().loadSyncCheckpoint(), /integrity check/);
});

test("successful completion history is idempotent after final checkpoint failure", async t => {
    const f = await fixture(t, [activity(22, 200), activity(11, 100)]);
    const store = f.store();
    let fail = true;
    await assert.rejects(runStravaSync({ store: { ...store, saveSyncCheckpoint: async state => {
        if (state.phase === "complete" && fail) { fail = false; throw new Error("interrupted final checkpoint"); }
        return store.saveSyncCheckpoint(state);
    } }, now: f.now, stravaGet: f.api }));
    const completedAt = (await store.readSyncStatus()).lastSuccessfulSync;
    await runStravaSync({ store: f.store(), now: f.now, stravaGet: async () => { throw new Error("Unexpected refetch"); } });
    assert.equal((await store.readSyncStatus()).lastSuccessfulSync, completedAt);
    assert.equal((await fs.readdir(path.join(f.root, "data/sync-history"))).filter(name => name.endsWith(".json")).length, 1);
});

test("a damaged pending receipt blocks replay before any API request or source write", async t => {
    const f = await fixture(t, [activity(22, 200), activity(11, 100)]);
    await assert.rejects(runStravaSync({ store: { ...f.store(), saveSyncedActivities: async () => { throw new Error("disk full"); } },
        now: f.now, stravaGet: f.api }));
    const checkpoint = await f.store().loadSyncCheckpoint();
    const filename = path.join(f.root, "data/strava-sync/receipts", checkpoint.runId, "22.json");
    const receipt = JSON.parse(await fs.readFile(filename));
    receipt.activity.name = "accidentally edited";
    await fs.writeFile(filename, JSON.stringify(receipt));
    await assert.rejects(runStravaSync({ store: f.store(), now: f.now,
        stravaGet: async () => { throw new Error("Unexpected API request"); } }), /integrity check/);
    assert.deepEqual((await f.store().readActivities()).map(a => a.id), [11]);
});

test("default batch never exceeds 50 data requests even with a very large history", async t => {
    const f = await fixture(t, Array.from({ length: 300 }, (_, index) => activity(1000 + index, 900 - index)).concat(activity(11, 100)));
    const result = await runStravaSync({ store: f.store(), now: f.now, stravaGet: f.api });
    assert.equal(result.pending, true);
    assert.equal(result.requests, 50);
    assert.equal(f.calls.length, 50);
    assert.equal((await f.store().loadSyncCheckpoint()).pagesProcessed, 50);
});

test("read and overall quotas determine quarter-hour versus UTC-midnight reset", () => {
    const now = Date.parse("2026-11-09T05:08:00Z");
    const headers = values => ({ get: name => values[name] || null });
    assert.equal(rateLimitReset(headers({ "x-readratelimit-limit": "100,1000", "x-readratelimit-usage": "100,120" }), now), "2026-11-09T05:15:00.000Z");
    assert.equal(rateLimitReset(headers({ "x-ratelimit-limit": "200,2000", "x-ratelimit-usage": "200,2000" }), now), "2026-11-10T00:00:00.000Z");
    assert.equal(rateLimitReset(undefined, now), null);
});

test("HTTP-layer budget exhausted by an auth retry pauses normally with persisted progress", async t => {
    const f = await fixture(t);
    let calls = 0;
    const result = await runStravaSync({ store: f.store(), now: f.now, stravaGet: async endpoint => {
        if (++calls === 2) throw Object.assign(new Error("HTTP budget exhausted"), { code: "SYNC_BATCH_LIMIT" });
        return f.api(endpoint);
    } });
    assert.equal(result.pending, true);
    assert.equal(result.resume.pauseReason, "batch_limit");
    assert.equal((await f.store().loadSyncCheckpoint()).pagesProcessed, 1);
    assert.equal((await f.store().readSyncStatus()).lastSuccessfulSync, null);
});
