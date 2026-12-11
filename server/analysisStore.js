const { execFile } = require("child_process");
const path = require("path");
const { promisify } = require("util");

const run = promisify(execFile);

async function readAnalysis() {
    const root = path.resolve(__dirname, "..");
    const { stdout } = await run("python3", [path.join(root, "scripts/storage.py"), "frontend-data"], {
        cwd: root,
        maxBuffer: 16 * 1024 * 1024,
        timeout: 15000,
    });
    return JSON.parse(stdout);
}

async function previewAnalysis(activityId, hills) {
    const root = path.resolve(__dirname, "..");
    const { stdout } = await run("python3", [path.join(root, "scripts/storage.py"), "analysis-preview", String(activityId), "--hills", String(hills)], {
        cwd: root, maxBuffer: 1024 * 1024, timeout: 15000,
    });
    return JSON.parse(stdout);
}

module.exports = { readAnalysis, previewAnalysis };
