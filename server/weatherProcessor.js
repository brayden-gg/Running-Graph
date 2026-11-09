const { execFile } = require("child_process");
const { promisify } = require("util");
const path = require("path");

function createWeatherProcessor(root, execute = promisify(execFile), pause = ms => new Promise(resolve => setTimeout(resolve, ms))) {
    const script = path.resolve(__dirname, "../scripts/storage.py");
    let completed = async () => {};
    let job = null, starting = false, externalRunning = false, progress = null, lastError = null;
    async function persistedStatus() {
        try {
            const { stdout } = await execute("python3", [script, "--database", path.join(root, "data/running.sqlite3"), "weather-status"],
                { cwd: root, timeout: 15000, maxBuffer: 1024 * 1024 });
            const current = JSON.parse(stdout);
            externalRunning = current.phase === "running";
            return lastError && current.phase === "pending" ? { ...current, phase: "failed", message: lastError } : current;
        } catch (error) {
            return { phase: "failed", message: "Weather status is unavailable. Saved activities and weather are retained." };
        }
    }
    async function status() {
        return job || starting ? { phase: "running", progress } : persistedStatus();
    }
    async function start({ automatic = false } = {}) {
        if (job || starting) return { phase: "running", progress };
        starting = true;
        let current;
        try {
            // Read persisted coverage even after a server restart. Do not fetch
            // weather simply because a page or status endpoint was opened.
            current = await persistedStatus();
            if (["current", "running"].includes(current.phase) ||
                (current.phase === "failed" && (automatic || !Number.isInteger(current.pending)))) return current;
            lastError = null;
            progress = null;
            // Keep ownership across batches so status and duplicate starts see
            // one continuous job. Batch size bounds backups and child timeouts.
            job = (async () => {
                while (true) {
                    const child = execute("python3", [script, "--database", path.join(root, "data/running.sqlite3"), "weather-backfill",
                        "--limit", "25", "--delay", "1", "--progress-every", "1"],
                        { cwd: root, timeout: 120000, maxBuffer: 1024 * 1024 });
                    let buffer = "";
                    child.child?.stderr?.on("data", chunk => {
                        buffer += chunk.toString();
                        const lines = buffer.split("\n");
                        buffer = lines.pop();
                        for (const line of lines) {
                            try { progress = JSON.parse(line); } catch (_) { /* Diagnostic line, not progress. */ }
                        }
                    });
                    const { stdout } = await child;
                    const result = JSON.parse(stdout);
                    if (result.stopped_on_error || result.interrupted) throw new Error("Processing stopped");
                    if (!Number.isInteger(result.remaining) || result.remaining < 0) throw new Error("Invalid remaining count");
                    // Downstream errors do not change successful weather coverage.
                    if (result.remaining === 0) {
                        await Promise.resolve().then(() => completed()).catch(() => {});
                        return;
                    }
                    if (!Number.isInteger(result.processed) || result.processed <= 0) throw new Error("Processing made no progress");
                    // Keep request spacing across subprocess batch boundaries too.
                    await pause(1000);
                }
            })().catch(() => {
                lastError = "Weather processing stopped. Completed results are saved; retry when ready.";
            }).finally(() => { job = null; externalRunning = false; });
            return { ...current, phase: "running", progress: null };
        } catch (error) {
            lastError = "Weather processing could not start. Saved activities and weather are retained.";
            return { phase: "failed", message: lastError };
        } finally {
            starting = false;
        }
    }
    return { start, status, onComplete: callback => { completed = callback; }, isRunning: () => !!job || starting || externalRunning };
}

module.exports = { ...createWeatherProcessor(path.resolve(__dirname, "..")), createWeatherProcessor };
