const express = require("express");
const fs = require("fs");
const fsp = fs.promises;
const fetch = require("node-fetch");
const { readAnalysis, previewAnalysis } = require("./server/analysisStore");
const syncStore = require("./server/syncStatus");
const { runStravaSync, pendingStatus, validateCheckpoint, rateLimitReset } = require("./server/stravaSync");
const activityImporter = require("./server/activityImport");
const weatherProcessor = require("./server/weatherProcessor");
const analysisProcessor = require("./server/analysisProcessor");
const { updateLocation } = require("./server/geographyStore");
weatherProcessor.onComplete(async () => {
    if ((await activityImporter.status()).phase === "current") await analysisProcessor.start({ automatic: true });
});
async function analysisAfterWeather(weatherStatus) {
    return weatherStatus.phase === "current" ? analysisProcessor.start({ automatic: true }) : { phase: "waiting_weather" };
}
const app = express();
require("dotenv").config();
let config = JSON.parse(fs.readFileSync("config.json", "utf8"));
let updateInProgress = false;
let processingRequest = false;
let syncProgress = null;
let syncRequestsRemaining = 0;

// Express 4 does not handle rejected async route promises on its own.
const asyncRoute = handler => async (request, response) => {
    try { await handler(request, response); }
    catch (error) {
        console.error("Request failed:", error.message);
        if (!response.headersSent) response.status(500).json({ message: "Request could not complete. Saved data is retained; retry when ready." });
    }
};
const processingRoute = handler => asyncRoute(async (request, response) => {
    if (processingRequest || updateInProgress) {
        return response.status(409).json({ message: "Sync or saved-data processing is already running" });
    }
    processingRequest = true;
    try { await handler(request, response); }
    finally { processingRequest = false; }
});

app.listen(3000, () => {
    console.log("Listening at 3000");
});

async function saveTokens(tokens) {
    config.generated_token = tokens.access_token;
    config.refresh_token = tokens.refresh_token || config.refresh_token;
    config.expires_at = tokens.expires_at;
    await fsp.writeFile("config.json", JSON.stringify(config));
}

async function exchangeTokens(parameters) {
    const resp = await fetch("https://www.strava.com/oauth/token", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ client_id: config.client_id, client_secret: config.client_secret, ...parameters }),
    });
    const tokens = await resp.json();
    if (!resp.ok || !tokens.access_token) {
        const error = new Error("Strava token exchange failed");
        error.status = resp.ok ? 502 : resp.status;
        throw error;
    }
    await saveTokens(tokens);
    return tokens;
}

async function stravaGet(path, retry = true) {
    if (retry && config.refresh_token && config.expires_at <= Date.now() / 1000 + 60) {
        await exchangeTokens({ grant_type: "refresh_token", refresh_token: config.refresh_token });
    }
    if (syncRequestsRemaining <= 0) {
        throw Object.assign(new Error("Sync batch request budget reached"), { code: "SYNC_BATCH_LIMIT" });
    }
    syncRequestsRemaining--;
    const resp = await fetch(`https://www.strava.com/api/v3/${path}`, {
        headers: { Authorization: `Bearer ${config.generated_token}` },
    });
    if (resp.status === 401 && retry && config.refresh_token) {
        await exchangeTokens({ grant_type: "refresh_token", refresh_token: config.refresh_token });
        return stravaGet(path, false);
    }
    const json = await resp.json();
    if (!resp.ok || json.errors) {
        const error = new Error(json.message || "Strava request failed");
        error.status = resp.ok ? 502 : resp.status;
        error.details = json.errors;
        if (resp.status === 429) error.retryAt = rateLimitReset(resp.headers);
        throw error;
    }
    return json;
}

app.use(express.static("public"));
app.use(
    express.json({
        limit: "1mb",
    })
);

app.get("/weather/:loc", (request, response) => {
    response.status(410).json({ message: "Coordinate-based weather lookup is retired. Use saved weather by activity ID from /getData." });
});

app.get("/quit", asyncRoute(async (request, response) => {
    response.end();
    process.exit();
}));

app.get("/update", asyncRoute(async (request, response) => {
    if (processingRequest || updateInProgress || activityImporter.isRunning() || weatherProcessor.isRunning() || analysisProcessor.isRunning()) {
        return response.status(409).json({ message: "Sync or saved-data processing is already running" });
    }
    updateInProgress = true;
    syncRequestsRemaining = 50;
    syncProgress = { phase: "listing", page: 1, completed: 0, total: 0 };
    try {
        let result, syncError;
        try {
            result = await runStravaSync({ store: syncStore, stravaGet,
                onProgress: progress => { syncProgress = progress; } });
        } catch (error) {
            syncError = error;
        }
        syncProgress = { phase: "importing" };
        let activityImport;
        try { activityImport = await activityImporter.run(); }
        catch (error) {
            console.error("Activity import failed:", error.message);
            activityImport = { phase: "failed", message: "Activity import failed. Downloads are saved; retry the import." };
        }
        const weatherStatus = activityImport.phase === "current"
            ? await weatherProcessor.start({ automatic: true }) : { phase: "waiting_import" };
        const analysisStatus = await analysisAfterWeather(weatherStatus);
        if (syncError) {
            response.status(syncError.status || 500).json({ message: syncError.message, errors: syncError.details || [],
                resume: syncError.resume, addedActivities: syncError.addedActivities || 0, activityImport, weatherStatus, analysisStatus });
        } else response.json({ ...result, requests: 50 - syncRequestsRemaining, activityImport, weatherStatus, analysisStatus });
    } finally {
        updateInProgress = false;
        syncProgress = null;
    }
}));

app.post("/import-activities", processingRoute(async (request, response) => {
    if (updateInProgress || activityImporter.isRunning() || weatherProcessor.isRunning() || analysisProcessor.isRunning()) {
        return response.status(409).json({ activityImport: { phase: "running" }, message: "Sync or saved-data processing is already running" });
    }
    try {
        const activityImport = await activityImporter.run();
        const weatherStatus = activityImport.phase === "current"
            ? await weatherProcessor.start({ automatic: true }) : { phase: "waiting_import" };
        response.json({ activityImport, weatherStatus, analysisStatus: await analysisAfterWeather(weatherStatus) });
    }
    catch (error) {
        console.error("Activity import retry failed:", error.message);
        response.status(503).json({ activityImport: { phase: "failed", message: "Activity import failed. Downloads are saved; retry the import." } });
    }
}));

app.post("/process-weather", processingRoute(async (request, response) => {
    if (updateInProgress || activityImporter.isRunning() || analysisProcessor.isRunning()) {
        return response.status(409).json({ message: "Wait for sync, activity import and analysis to finish" });
    }
    const imported = await activityImporter.status();
    if (imported.phase !== "current") {
        return response.status(409).json({ message: "Import saved activities before processing weather", weatherStatus: { phase: "waiting_import" } });
    }
    const weatherStatus = await weatherProcessor.start();
    response.status(weatherStatus.phase === "running" ? 202 : weatherStatus.phase === "failed" ? 503 : 200).json({ weatherStatus, analysisStatus: await analysisAfterWeather(weatherStatus) });
}));

app.post("/process-analysis", processingRoute(async (request, response) => {
    if (updateInProgress || activityImporter.isRunning() || weatherProcessor.isRunning()) {
        return response.status(409).json({ message: "Wait for sync, import and weather processing to finish" });
    }
    if ((await activityImporter.status()).phase !== "current" || (await weatherProcessor.status()).phase !== "current") {
        return response.status(409).json({ message: "Finish activity import and weather before calculating analysis" });
    }
    const analysisStatus = await analysisProcessor.start();
    response.status(analysisStatus.phase === "running" ? 202 : ["failed", "source_missing"].includes(analysisStatus.phase) ? 503 : 200).json({ analysisStatus });
}));

app.get("/sync-status", asyncRoute(async (request, response) => {
    response.set("Cache-Control", "no-store");
    try {
        const checkpoint = await syncStore.loadSyncCheckpoint();
        if (checkpoint) validateCheckpoint(checkpoint);
        response.json({ ...await syncStore.readSyncStatus(), inProgress: updateInProgress, progress: syncProgress,
            pendingSync: pendingStatus(checkpoint), activityImport: await activityImporter.status(), weatherStatus: await weatherProcessor.status(), analysisStatus: await analysisProcessor.status() });
    } catch (error) {
        response.status(500).json({ message: "Could not read sync history", inProgress: updateInProgress, progress: syncProgress });
    }
}));

app.get("/getData", asyncRoute(async (request, response) => {
    try {
        const STRAVA_DATA = JSON.parse(await fsp.readFile("strava-data.json", "utf8"));
        let analysis;
        try {
            analysis = await readAnalysis();
        } catch (error) {
            console.error("Could not read ID-linked weather and race analysis:", error.message);
            analysis = { analysisByActivityId: {}, analysisInfo: { warning: "Race analysis is unavailable. Check the SQLite database and Python installation." }, weatherByActivityId: {}, weatherInfo: { warning: "Saved weather is unavailable. Check the SQLite database and Python installation." } };
        }
        response.json({
            strava: STRAVA_DATA,
            ...analysis,
        });
    } catch (error) {
        response.status(500).json({ message: "Could not load saved activity data" });
    }
}));

app.post("/activity-location/:id", processingRoute(async (request, response) => {
    const activityId = Number(request.params.id);
    const placeId = request.body?.place_id;
    if (!Number.isSafeInteger(activityId) || activityId <= 0 ||
        (placeId !== null && (typeof placeId !== "string" || !/^(US-[A-Z]{2}|COUNTRY-[A-Z0-9-]{3})$/.test(placeId)))) {
        return response.status(400).json({ message: "Choose a valid state or country, or automatic assignment" });
    }
    try { response.json(await updateLocation(activityId, placeId)); }
    catch (_) { response.status(422).json({ message: "Location correction could not be saved. Check the activity and geographic cache." }); }
}));

app.get("/runCalc/:query", (request, response) => {
    response.status(410).json({ message: "Remote HTML calculator retired; calculations now run locally by activity ID." });
});

app.get("/analysis/:id/hills/:hills", asyncRoute(async (request, response) => {
    const activityId = Number(request.params.id);
    const hills = Number(request.params.hills);
    if (!Number.isSafeInteger(activityId) || activityId <= 0 || !Number.isFinite(hills) || hills < 0 || hills > 100000) {
        return response.status(400).json({ message: "Invalid activity ID or hypothetical climbing" });
    }
    try {
        response.json(await previewAnalysis(activityId, hills));
    } catch (error) {
        response.status(422).json({ message: "Local calculation unavailable. Check the imported activity and pinned calculator source." });
    }
}));

app.post("/updateRaceAnalysis", asyncRoute(async (request, response) => {
    response.status(409).json({ message: "Legacy positional analysis writes are disabled. Analysis is generated locally by activity ID." });
}));

// Retain the source files; legacy positional repair commands can discard or misalign them.
app.get("/delete/:until", (request, response) => {
    response.status(409).json({ message: "Positional deletion is disabled to preserve source data." });
});

app.get("/reloadAtIndex/:index/:runId", (request, response) => {
    response.status(409).json({ message: "Positional reload is disabled. Activity refresh by ID is a later migration step." });
});

app.get("/fixCode/:code", asyncRoute(async (request, response) => {
    try {
        await exchangeTokens({ grant_type: "authorization_code", code: request.params.code });
        response.set("Cache-Control", "no-store");
        response.json({ success: true });
    } catch (error) {
        response.status(error.status || 500).json({ success: false, message: error.message });
    }
}));

app.get("/config", asyncRoute(async (request, response) => {
    response.set("Cache-Control", "no-store");
    response.json({ client_id: config.client_id });
}));
