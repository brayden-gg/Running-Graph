const fs = require("fs").promises;
const path = require("path");
const { randomUUID } = require("crypto");
const { constants } = require("fs");
const { createHash } = require("crypto");

function createSyncStore(root) {
    const directory = path.join(root, "data/sync-history");

    async function readSyncStatus() {
        let names;
        try {
            names = await fs.readdir(directory);
        } catch (error) {
            if (error.code === "ENOENT") return { lastSuccessfulSync: null };
            throw error;
        }
        const events = await Promise.all(names.filter(name => name.endsWith(".json")).map(async name =>
            JSON.parse(await fs.readFile(path.join(directory, name), "utf8"))));
        const last = events.filter(event => Number.isFinite(Date.parse(event.completedAt)))
            .sort((a, b) => Date.parse(b.completedAt) - Date.parse(a.completedAt))[0];
        return { lastSuccessfulSync: last?.completedAt || null };
    }

    async function recordSyncSuccess(details) {
        const event = { ...details, completedAt: new Date().toISOString() };
        await fs.mkdir(directory, { recursive: true });
        const filename = path.join(directory, `${details.runId || randomUUID()}.json`);
        try {
            const existing = JSON.parse(await fs.readFile(filename, "utf8"));
            return { lastSuccessfulSync: existing.completedAt };
        } catch (error) {
            if (error.code !== "ENOENT") throw error;
        }
        const temporary = filename + `.${randomUUID()}.tmp`;
        await fs.writeFile(temporary, JSON.stringify(event), { flag: "wx" });
        await fs.rename(temporary, filename);
        return { lastSuccessfulSync: event.completedAt };
    }

    async function saveSyncedActivities(activities) {
        const snapshots = path.join(root, "data/activity-sync-snapshots");
        const source = path.join(root, "strava-data.json");
        await fs.mkdir(snapshots, { recursive: true });
        await fs.copyFile(source, path.join(snapshots, `${randomUUID()}.json`), constants.COPYFILE_EXCL);
        const temporary = source + ".tmp";
        await fs.writeFile(temporary, JSON.stringify(activities));
        await fs.rename(temporary, source);
    }

    const checkpoints = path.join(root, "data/strava-sync/checkpoints");
    async function loadSyncCheckpoint() {
        let names;
        try { names = await fs.readdir(checkpoints); }
        catch (error) { if (error.code === "ENOENT") return null; throw error; }
        const filename = names.filter(name => name.endsWith(".json")).sort().at(-1);
        if (!filename) return null;
        const record = JSON.parse(await fs.readFile(path.join(checkpoints, filename), "utf8"));
        const digest = createHash("sha256").update(JSON.stringify(record.state)).digest("hex");
        if (digest !== record.sha256) throw new Error("Sync checkpoint failed its integrity check; existing files were retained");
        return record.state;
    }
    async function saveSyncCheckpoint(state) {
        const next = { ...state, revision: state.revision + 1 };
        await fs.mkdir(checkpoints, { recursive: true });
        const temporary = path.join(checkpoints, `.${randomUUID()}.tmp`);
        await fs.writeFile(temporary, JSON.stringify({ state: next,
            sha256: createHash("sha256").update(JSON.stringify(next)).digest("hex") }), { flag: "wx" });
        await fs.rename(temporary, path.join(checkpoints, `${String(next.revision).padStart(16, "0")}-${randomUUID()}.json`));
        return next;
    }
    function receiptPath(runId, id) {
        if (!/^[\da-f-]{36}$/.test(runId) || !Number.isSafeInteger(id) || id <= 0) throw new Error("Invalid sync receipt identity");
        return path.join(root, "data/strava-sync/receipts", runId, `${id}.json`);
    }
    async function readSyncReceipt(runId, id) {
        let raw;
        try { raw = await fs.readFile(receiptPath(runId, id), "utf8"); }
        catch (error) { if (error.code === "ENOENT") return null; throw error; }
        const record = JSON.parse(raw);
        const digest = createHash("sha256").update(JSON.stringify(record.activity)).digest("hex");
        if (record.activity?.id !== id || digest !== record.sha256) throw new Error(`Sync receipt ${id} failed its integrity check`);
        return record.activity;
    }
    async function saveSyncReceipt(runId, activity) {
        if (await readSyncReceipt(runId, activity.id)) return;
        const filename = receiptPath(runId, activity.id);
        await fs.mkdir(path.dirname(filename), { recursive: true });
        const temporary = filename + `.${randomUUID()}.tmp`;
        const record = { activity, sha256: createHash("sha256").update(JSON.stringify(activity)).digest("hex") };
        await fs.writeFile(temporary, JSON.stringify(record), { flag: "wx" });
        await fs.rename(temporary, filename);
    }
    async function readActivities() {
        return JSON.parse(await fs.readFile(path.join(root, "strava-data.json"), "utf8"));
    }

    return { readSyncStatus, recordSyncSuccess, saveSyncedActivities, loadSyncCheckpoint, saveSyncCheckpoint,
        readSyncReceipt, saveSyncReceipt, readActivities };
}

module.exports = { ...createSyncStore(path.resolve(__dirname, "..")), createSyncStore };
