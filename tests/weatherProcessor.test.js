const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { createWeatherProcessor } = require("../server/weatherProcessor");
const { createActivityImporter } = require("../server/activityImport");

test("status checks and cached coverage do not start weather requests", async () => {
    const calls = [];
    const processor = createWeatherProcessor("/tmp/fixture", async (program, args) => {
        calls.push(args);
        assert(args.includes("weather-status"));
        return { stdout: '{"phase":"current","pending":0}' };
    });
    assert.equal((await processor.status()).phase, "current");
    assert.equal((await processor.start({ automatic: true })).phase, "current");
    assert.equal(calls.length, 2);
});

test("concurrent starts share one job that continues successful weather batches", async () => {
    let readStatus, finish, jobs = 0;
    const processor = createWeatherProcessor("/tmp/fixture", (program, args) => {
        if (args.includes("weather-status")) return new Promise(resolve => { readStatus = resolve; });
        jobs++;
        assert.equal(args[args.indexOf("--limit") + 1], "25");
        assert.equal(args[args.indexOf("--delay") + 1], "1");
        return new Promise(resolve => { finish = resolve; });
    }, async ms => { assert.equal(ms, 1000); });
    const starting = processor.start();
    assert.equal((await processor.start()).phase, "running");
    readStatus({ stdout: '{"phase":"pending","pending":50}' });
    assert.equal((await starting).phase, "running");
    assert.equal(jobs, 1);
    assert(processor.isRunning());
    finish({ stdout: '{"remaining":25,"processed":25}' });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(jobs, 2);
    assert.equal(processor.isRunning(), true);
    assert.equal((await processor.start()).phase, "running");
    assert.equal(jobs, 2);
    finish({ stdout: '{"remaining":0,"processed":25}' });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(processor.isRunning(), false);
});

test("provider failure requires explicit retry rather than another automatic batch", async () => {
    let jobs = 0;
    const processor = createWeatherProcessor("/tmp/fixture", async (program, args) => {
        if (args.includes("weather-status")) return { stdout: '{"phase":"pending","pending":1}' };
        jobs++;
        throw new Error("HTTP 429");
    });
    await processor.start();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal((await processor.status()).phase, "failed");
    await processor.start({ automatic: true });
    assert.equal(jobs, 1);
    await processor.start();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(jobs, 2);
});

test("real worker drains more than two batches without any provider request", async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "graph-weather-worker-"));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    await fs.writeFile(path.join(root, "strava-data.json"), JSON.stringify(Array.from({ length: 60 }, (_, i) => ({ id: i + 1, start_latlng: [] }))));
    await createActivityImporter(root).run();
    const processor = createWeatherProcessor(root, undefined, async () => {});
    assert.equal((await processor.start()).phase, "running");
    for (let i = 0; i < 500 && processor.isRunning(); i++) await new Promise(resolve => setTimeout(resolve, 10));
    const current = await processor.status();
    assert.equal(current.phase, "current");
    assert.equal(current.cached.unavailable, 60);
    const requests = await fs.readdir(path.join(root, "data/weather-fetches"));
    for (const directory of requests) assert(!(await fs.readdir(path.join(root, "data/weather-fetches", directory))).includes("response.json"));
});

test("only fully completed weather hands off analysis and downstream failure stays separate", async () => {
    for (const result of [{ remaining: 1, stopped_on_error: true }, { remaining: 0, interrupted: true }, { remaining: 0 }]) {
        let handoffs = 0;
        const worker = createWeatherProcessor("/tmp/fixture", async (program, args) => ({ stdout: JSON.stringify(
            args.includes("weather-status") ? { phase: "pending", pending: 1 } : result) }));
        worker.onComplete(async () => { handoffs++; throw new Error("downstream unavailable"); });
        await worker.status();
        assert.equal(handoffs, 0);
        await worker.start();
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(handoffs, result.remaining === 0 && !result.interrupted ? 1 : 0);
        if (!result.interrupted && !result.stopped_on_error) assert.equal((await worker.status()).phase, "pending");
    }
});


test("weather hands off once after all batches and stops immediately if a later batch fails", async () => {
    for (const fail of [false, true]) {
        let jobs = 0, handoffs = 0;
        const worker = createWeatherProcessor("/tmp/fixture", async (program, args) => {
            if (args.includes("weather-status")) return { stdout: '{"phase":"pending","pending":60}' };
            jobs++;
            if (fail && jobs === 2) throw new Error("HTTP 429");
            return { stdout: JSON.stringify({ remaining: Math.max(0, 60 - jobs * 25), processed: jobs === 3 ? 10 : 25 }) };
        }, async () => {});
        worker.onComplete(() => { handoffs++; });
        await worker.start();
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(jobs, fail ? 2 : 3);
        assert.equal(handoffs, fail ? 0 : 1);
        assert.equal(worker.isRunning(), false);
        if (fail) {
            assert.equal((await worker.status()).phase, "failed");
            await worker.start({ automatic: true });
            assert.equal(jobs, 2);
        }
    }
});
