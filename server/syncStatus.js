const fs = require("fs").promises;
const path = require("path");
const { randomUUID } = require("crypto");
const { constants } = require("fs");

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
        await fs.writeFile(path.join(directory, `${randomUUID()}.json`), JSON.stringify(event), { flag: "wx" });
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

    return { readSyncStatus, recordSyncSuccess, saveSyncedActivities };
}

module.exports = { ...createSyncStore(path.resolve(__dirname, "..")), createSyncStore };
