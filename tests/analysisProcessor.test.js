const test = require("node:test");
const assert = require("node:assert/strict");
const { createAnalysisProcessor } = require("../server/analysisProcessor");
const tick = () => new Promise(resolve => setImmediate(resolve));

test("read-only analysis status and non-actionable states never launch a worker", async () => {
    for (const phase of ["current", "blocked", "source_missing", "running", "failed"]) {
        const worker = createAnalysisProcessor("/tmp/fixture", async (program, args) => {
            assert(args.includes("analysis-status"));
            return { stdout: JSON.stringify({ phase, pending: 2 }) };
        });
        assert.equal((await worker.status()).phase, phase);
        assert.equal((await worker.start({ automatic: true })).phase, phase);
    }
});

test("analysis starts one bounded local worker and failures require explicit retry", async () => {
    let finish, jobs = 0;
    const worker = createAnalysisProcessor("/tmp/fixture", (program, args) => {
        if (args.includes("analysis-status")) return Promise.resolve({ stdout: '{"phase":"pending","pending":2}' });
        assert.equal(program, "python3");
        assert(args.includes("analysis-backfill"));
        assert.equal(args[args.indexOf("--limit") + 1], "25");
        jobs++;
        return new Promise((resolve, reject) => { finish = { resolve, reject }; });
    });
    const start = worker.start();
    assert.equal((await worker.start()).phase, "running");
    await start;
    assert.equal(jobs, 1);
    finish.reject(new Error("calculator failed"));
    await tick();
    assert.equal((await worker.status()).phase, "failed");
    await worker.start({ automatic: true });
    assert.equal(jobs, 1);
    await worker.start();
    assert.equal(jobs, 2);
    finish.resolve({ stdout: '{"remaining":0}' });
    await tick();
    assert.equal(worker.isRunning(), false);
});


test("analysis drains multiple successful batches without a resume click", async () => {
    let jobs = 0;
    const worker = createAnalysisProcessor("/tmp/fixture", async (program, args) => {
        if (args.includes("analysis-status")) return { stdout: '{"phase":"pending","pending":63}' };
        jobs++;
        return { stdout: JSON.stringify({ remaining: Math.max(0, 63 - jobs * 25), processed: jobs === 3 ? 13 : 25 }) };
    });
    await worker.start();
    await tick();
    assert.equal(jobs, 3);
    assert.equal(worker.isRunning(), false);
});

test("analysis stops rather than spinning if a batch makes no progress", async () => {
    let jobs = 0;
    const worker = createAnalysisProcessor("/tmp/fixture", async (program, args) => {
        if (args.includes("analysis-status")) return { stdout: '{"phase":"pending","pending":1}' };
        jobs++;
        return { stdout: '{"remaining":1,"processed":0}' };
    });
    await worker.start();
    await tick();
    assert.equal(jobs, 1);
    assert.equal((await worker.status()).phase, "failed");
    await worker.start({ automatic: true });
    assert.equal(jobs, 1);
});
