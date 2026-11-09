const { randomUUID } = require("crypto");

function validId(id) { return Number.isSafeInteger(id) && id > 0; }
function timestamp(date) { return Math.floor(Date.parse(date) / 1000); }
function progress(state) {
    return { phase: state.phase, page: state.pagesProcessed + 1, discovered: state.queue.length,
        completed: state.downloaded, total: state.queue.length };
}
function pendingStatus(state) {
    if (!state || state.phase === "complete") return null;
    return { ...progress(state), pauseReason: state.pauseReason || null, retryAt: state.retryAt || null };
}

function validateCheckpoint(state) {
    if (!state || state.version !== 1 || !["listing", "downloading", "complete"].includes(state.phase) ||
        typeof state.runId !== "string" || !/^[\da-f-]{36}$/.test(state.runId) ||
        !Number.isSafeInteger(state.revision) || state.revision < 1 ||
        !Number.isSafeInteger(state.before) || !Number.isSafeInteger(state.page) || state.page < 1 ||
        !Number.isSafeInteger(state.pagesProcessed) || state.pagesProcessed < 0 ||
        !Number.isSafeInteger(state.downloaded) || state.downloaded < 0 ||
        !Array.isArray(state.queue) || state.downloaded > state.queue.length ||
        state.queue.some(item => !validId(item.id) || !Number.isSafeInteger(item.time)) ||
        new Set(state.queue.map(item => item.id)).size !== state.queue.length) {
        throw new Error("Invalid sync checkpoint. Existing files were retained; inspect data/strava-sync before retrying.");
    }
    return state;
}

function rateLimitReset(headers, now = Date.now()) {
    if (!headers?.get) return null;
    const resets = [];
    const retry = headers.get("retry-after");
    if (retry && Number.isFinite(Number(retry))) resets.push(now + Number(retry) * 1000);
    else if (retry && Number.isFinite(Date.parse(retry))) resets.push(Date.parse(retry));
    for (const prefix of ["x-ratelimit", "x-readratelimit"]) {
        const limits = (headers.get(prefix + "-limit") || "").split(",").map(Number);
        const usage = (headers.get(prefix + "-usage") || "").split(",").map(Number);
        if (limits.length !== 2 || usage.length !== 2 || limits.some(value => !Number.isFinite(value) || value <= 0)) continue;
        if (usage[0] >= limits[0]) resets.push((Math.floor(now / 900000) + 1) * 900000);
        if (usage[1] >= limits[1]) {
            const date = new Date(now);
            resets.push(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + 1));
        }
    }
    const reset = Math.max(...resets);
    return Number.isFinite(reset) && reset > now ? new Date(reset).toISOString() : null;
}

async function runStravaSync({ store, stravaGet, onProgress = () => {}, maxRequests = 50, now = () => Date.now() }) {
    if (!Number.isInteger(maxRequests) || maxRequests < 1 || maxRequests > 50) throw new Error("Sync request budget must be 1–50");
    let state = await store.loadSyncCheckpoint();
    if (state) validateCheckpoint(state);
    let activities = await store.readActivities();
    if (!Array.isArray(activities) || activities.some(activity => !validId(activity?.id)) ||
        new Set(activities.map(activity => activity.id)).size !== activities.length) {
        throw new Error("Saved activity IDs are missing or duplicated; source data was not changed.");
    }
    const known = new Set(activities.map(activity => activity.id));
    if (!state || state.phase === "complete") {
        const previousRevision = state?.revision || 0;
        const newest = activities.reduce((latest, activity) => !latest || timestamp(activity.start_date) > timestamp(latest.start_date) ? activity : latest, null);
        state = await store.saveSyncCheckpoint({ version: 1, revision: previousRevision, runId: randomUUID(),
            createdAt: new Date(now()).toISOString(), phase: "listing", anchorId: newest?.id || null,
            before: Math.floor(now() / 1000) + 1, page: 1, pagesProcessed: 0, queue: [], downloaded: 0 });
    }
    let requests = 0;
    let added = 0;
    async function save(changes = {}) {
        state = await store.saveSyncCheckpoint({ ...state, ...changes });
        onProgress(progress(state));
    }
    async function flushDownloaded() {
        const additions = [];
        for (const item of state.queue.slice(0, state.downloaded)) {
            if (known.has(item.id)) continue;
            const receipt = await store.readSyncReceipt(state.runId, item.id);
            if (!receipt) throw new Error(`Downloaded activity ${item.id} is missing its receipt; no data was discarded.`);
            additions.push(receipt);
        }
        if (additions.length) {
            // Download order is oldest first; preserve the existing array's order.
            activities = [...additions.reverse(), ...activities];
            await store.saveSyncedActivities(activities);
            additions.forEach(activity => known.add(activity.id));
            added += additions.length;
        }
    }
    onProgress(progress(state));
    try {
        // Replay committed receipts before any API request after a restart.
        await flushDownloaded();
        if (state.retryAt && Date.parse(state.retryAt) > now()) {
            const error = new Error("Strava rate limit has not reset yet; progress is saved.");
            error.status = 429;
            error.retryAt = state.retryAt;
            throw error;
        }
        await save({ pauseReason: null, retryAt: null });
        while (state.phase === "listing" && requests < maxRequests) {
            const parameters = new URLSearchParams({ per_page: "200", before: String(state.before), page: String(state.page) });
            requests++;
            const page = await stravaGet(`athlete/activities?${parameters}`);
            if (!Array.isArray(page)) throw new Error("Invalid Strava activity list");
            const queued = new Set(state.queue.map(item => item.id));
            const nextQueue = state.queue.slice();
            let complete = page.length === 0;
            let oldest = Infinity;
            for (const activity of page) {
                if (!validId(activity?.id)) throw new Error("Invalid ID in Strava activity list");
                if (activity.id === state.anchorId) { complete = true; break; }
                const time = timestamp(activity.start_date);
                if (!Number.isSafeInteger(time) || time >= state.before) throw new Error("Invalid or out-of-window Strava activity date");
                oldest = Math.min(oldest, time);
                if (!known.has(activity.id) && !queued.has(activity.id)) {
                    nextQueue.push({ id: activity.id, time });
                    queued.add(activity.id);
                }
            }
            if (complete) {
                nextQueue.sort((a, b) => a.time - b.time || a.id - b.id);
                await save({ phase: "downloading", queue: nextQueue, pagesProcessed: state.pagesProcessed + 1 });
            } else {
                // Overlap the boundary second. Duplicate IDs are harmless; this
                // avoids skipping tied timestamps or shifting pages of new uploads.
                const before = oldest + 1;
                await save({ queue: nextQueue, before,
                    page: before < state.before ? 1 : state.page + 1,
                    pagesProcessed: state.pagesProcessed + 1 });
            }
        }
        while (state.phase === "downloading" && state.downloaded < state.queue.length) {
            const id = state.queue[state.downloaded].id;
            let activity = await store.readSyncReceipt(state.runId, id);
            if (!activity && known.has(id)) activity = activities.find(item => item.id === id);
            if (!activity) {
                if (requests >= maxRequests) break;
                requests++;
                activity = await stravaGet(`activities/${id}`);
            }
            if (!activity || activity.id !== id || activity.errors || !Number.isFinite(Date.parse(activity.start_date))) {
                throw new Error("Invalid Strava activity response; failed responses are never saved as activities");
            }
            await store.saveSyncReceipt(state.runId, activity);
            await save({ downloaded: state.downloaded + 1 });
        }
        await flushDownloaded();
        if (state.phase === "downloading" && state.downloaded === state.queue.length) {
            const status = await store.recordSyncSuccess({ runId: state.runId, addedActivities: state.queue.length, totalActivities: activities.length });
            await save({ phase: "complete", pauseReason: null });
            return { ...status, pending: false, addedActivities: added, requests };
        }
        await save({ pauseReason: "batch_limit" });
        return { ...await store.readSyncStatus(), pending: true, addedActivities: added, requests, resume: pendingStatus(state) };
    } catch (error) {
        // API failures do not lose downloaded details or discovery progress.
        await flushDownloaded();
        if (error.code === "SYNC_BATCH_LIMIT") {
            await save({ pauseReason: "batch_limit" });
            return { ...await store.readSyncStatus(), pending: true, addedActivities: added, requests, resume: pendingStatus(state) };
        }
        await save({ pauseReason: error.status === 429 ? "rate_limit" : "error", retryAt: error.retryAt || null });
        error.resume = pendingStatus(state);
        error.addedActivities = added;
        throw error;
    }
}

module.exports = { runStravaSync, pendingStatus, validateCheckpoint, rateLimitReset };
