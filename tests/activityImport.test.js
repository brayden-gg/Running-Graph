const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { createActivityImporter } = require("../server/activityImport");

test("concurrent local import requests share a single process", async () => {
    let finish;
    const commands = [];
    const importer = createActivityImporter("/tmp/fixture", async (program, args) => {
        assert.equal(program, "python3");
        commands.push(args);
        return new Promise(resolve => { finish = resolve; });
    });
    const first = importer.run();
    const second = importer.run();
    assert.equal(first, second);
    assert(importer.isRunning());
    assert.deepEqual(await importer.status(), { phase: "running" });
    assert.equal(commands.length, 1);
    finish({ stdout: JSON.stringify({ phase: "current" }) });
    await first;
    assert.equal(importer.isRunning(), false);
});

test("failed imports remain retryable and never invoke a remote service", async () => {
    let fail = true;
    const importer = createActivityImporter("/tmp/fixture", async (program, args) => {
        assert.equal(program, "python3");
        if (args.includes("import-status")) return { stdout: '{"phase":"pending"}' };
        if (fail) throw new Error("SQLite busy");
        return { stdout: '{"phase":"current","added_activities":1}' };
    });
    await assert.rejects(importer.run(), /SQLite busy/);
    assert.equal((await importer.status()).phase, "failed");
    fail = false;
    assert.equal((await importer.run()).added_activities, 1);
});

test("real Python bridge imports full records and unchanged retries are no-ops", async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "graph-import-"));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const source = '[{"id":11,"name":"Full activity","description":"Preserve this","laps":[{"distance":400}],"resource_state":3}]';
    await fs.writeFile(path.join(root, "strava-data.json"), source);
    const importer = createActivityImporter(root);
    assert.equal((await importer.status()).phase, "pending");
    const result = await importer.run();
    assert.equal(result.added_activities, 1);
    assert.equal(result.phase, "current");
    const before = await fs.readFile(path.join(root, "data/running.sqlite3"));
    assert.equal((await importer.run()).skipped, true);
    assert.deepEqual(await fs.readFile(path.join(root, "data/running.sqlite3")), before);
    assert.equal(await fs.readFile(path.join(root, "strava-data.json"), "utf8"), source);
});
