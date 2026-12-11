const { execFile } = require('child_process');
const { promisify } = require('util');
const path = require('path');
const execute = promisify(execFile);

async function updateLocation(activityId, placeId) {
    const root = path.resolve(__dirname, '..');
    const args = [path.join(root, 'scripts/geography.py'), 'override', String(activityId), ...(placeId === null ? ['--clear'] : ['--place', placeId])];
    const { stdout } = await execute('python3', args, { cwd: root, timeout: 15000, maxBuffer: 1024 * 1024 });
    return JSON.parse(stdout);
}
module.exports = { updateLocation };
