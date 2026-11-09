const express = require("express");
const fs = require("fs");
const fsp = fs.promises;
const fetch = require("node-fetch");
const { readAnalysis, previewAnalysis } = require("./server/analysisStore");
const { readSyncStatus, recordSyncSuccess, saveSyncedActivities } = require("./server/syncStatus");
const app = express();
require("dotenv").config();
let config = JSON.parse(fs.readFileSync("config.json", "utf8"));
let updateInProgress = false;
let syncProgress = null;

const server = app.listen(3000, () => {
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

app.get("/quit", async (request, response) => {
    response.end();
    process.exit();
});

app.get("/update", async (request, response) => {
    if (updateInProgress) {
        return response.status(409).json({ message: "An update is already running" });
    }
    updateInProgress = true;
    syncProgress = { phase: "listing", page: 1, completed: 0, total: 0 };
    let STRAVA_DATA;
    let changed = false;
    try {
        STRAVA_DATA = JSON.parse(await fsp.readFile("strava-data.json", "utf8"));
        const mostRecentId = STRAVA_DATA.length ? STRAVA_DATA[0].id : null;
        const existingIds = new Set(STRAVA_DATA.map(activity => activity.id));
        const ids = [];
        let found = false;
        for (let page = 1; !found; page++) {
            syncProgress.page = page;
            const activities = await stravaGet(`athlete/activities?per_page=200&page=${page}`);
            if (!Array.isArray(activities)) throw new Error("Invalid Strava activity list");
            if (!activities.length) break;
            for (const activity of activities) {
                if (activity.id === mostRecentId) {
                    found = true;
                    break;
                }
                if (!existingIds.has(activity.id)) {
                    ids.push(activity.id);
                    existingIds.add(activity.id);
                }
            }
        }
        // Oldest first: a later update can resume from the latest saved success.
        syncProgress = { phase: "downloading", completed: 0, total: ids.length };
        for (let i = ids.length - 1; i >= 0; i--) {
            const activity = await stravaGet(`activities/${ids[i]}`);
            if (activity.id !== ids[i]) throw new Error("Invalid Strava activity response");
            STRAVA_DATA.unshift(activity);
            changed = true;
            syncProgress.completed++;
        }
        if (changed) {
            await saveSyncedActivities(STRAVA_DATA);
            changed = false;
        }
        const status = await recordSyncSuccess({ addedActivities: ids.length, totalActivities: STRAVA_DATA.length });
        response.json({ addedActivities: ids.length, ...status });
    } catch (error) {
        // Preserve successful downloads when a later request hits a limit.
        if (changed) {
            try {
                await saveSyncedActivities(STRAVA_DATA);
            } catch (saveError) {
                console.error("Could not save partial Strava update:", saveError.message);
            }
        }
        response.status(error.status || 500).json({ message: error.message, errors: error.details || [] });
    } finally {
        updateInProgress = false;
        syncProgress = null;
    }
});

app.get("/sync-status", async (request, response) => {
    response.set("Cache-Control", "no-store");
    try {
        response.json({ ...await readSyncStatus(), inProgress: updateInProgress, progress: syncProgress });
    } catch (error) {
        response.status(500).json({ message: "Could not read sync history", inProgress: updateInProgress, progress: syncProgress });
    }
});

app.get("/getData", async (request, response) => {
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
});

app.get("/runCalc/:query", (request, response) => {
    response.status(410).json({ message: "Remote HTML calculator retired; calculations now run locally by activity ID." });
});

app.get("/analysis/:id/hills/:hills", async (request, response) => {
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
});

app.post("/updateRaceAnalysis", async (request, response) => {
    response.status(409).json({ message: "Legacy positional analysis writes are disabled. ID-based generation is pending." });
});

// Retain the source files; legacy positional repair commands can discard or misalign them.
app.get("/delete/:until", (request, response) => {
    response.status(409).json({ message: "Positional deletion is disabled to preserve source data." });
});

app.get("/reloadAtIndex/:index/:runId", (request, response) => {
    response.status(409).json({ message: "Positional reload is disabled. Activity refresh by ID is a later migration step." });
});

app.get("/fixCode/:code", async (request, response) => {
    try {
        const tokens = await exchangeTokens({ grant_type: "authorization_code", code: request.params.code });
        response.json({ success: true, access_token: tokens.access_token });
    } catch (error) {
        response.status(error.status || 500).json({ success: false, message: error.message });
    }
});

app.get("/config", async (request, response) => {
    response.json(config);
});
