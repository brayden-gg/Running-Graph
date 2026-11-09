const { execFile } = require("child_process");
const path = require("path");
const { promisify } = require("util");

function createActivityImporter(root, execute = promisify(execFile)) {
    const script = path.resolve(__dirname, "../scripts/storage.py");
    const database = path.join(root, "data/running.sqlite3");
    let running = null;
    let lastError = null;
    async function command(name) {
        const args = [script, "--database", database, name, "--source-directory", root];
        if (name === "sync-import") args.push("--archive-directory", path.join(root, "data/archive"));
        const { stdout } = await execute("python3", args, { cwd: root, maxBuffer: 1024 * 1024, timeout: 120000 });
        return JSON.parse(stdout);
    }
    function run() {
        if (running) return running;
        lastError = null;
        running = command("sync-import").catch(error => {
            lastError = "Activity import failed. Downloads are saved; retry the import.";
            throw error;
        }).finally(() => { running = null; });
        return running;
    }
    async function status() {
        if (running) return { phase: "running" };
        try {
            const current = await command("import-status");
            return lastError && current.phase !== "current" ? { ...current, phase: "failed", message: lastError } : current;
        } catch (error) {
            return { phase: "failed", message: "Activity import status is unavailable. Downloads remain saved." };
        }
    }
    return { run, status, isRunning: () => running !== null };
}

module.exports = { ...createActivityImporter(path.resolve(__dirname, "..")), createActivityImporter };
