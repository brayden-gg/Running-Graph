const { execFile } = require("child_process");
const path = require("path");
const { promisify } = require("util");

const run = promisify(execFile);

async function readAnalysis() {
    const root = path.resolve(__dirname, "..");
    const { stdout } = await run("python3", [path.join(root, "scripts/storage.py"), "frontend-analysis"], {
        cwd: root,
        maxBuffer: 4 * 1024 * 1024,
        timeout: 15000,
    });
    return JSON.parse(stdout);
}

module.exports = { readAnalysis };
