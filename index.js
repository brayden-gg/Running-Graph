const express = require("express");
const fs = require("fs");
const fsp = fs.promises;
const fetch = require("node-fetch");
const { readAnalysis } = require("./server/analysisStore");
const app = express();
require("dotenv").config();
let config = JSON.parse(fs.readFileSync("config.json", "utf8"));
let updateInProgress = false;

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

app.get("/weather/:loc", async (request, response) => {
    const apiResp = await fetch(`https://api.darksky.net/forecast/${process.env.WEATHER_KEY}/${request.params.loc}`);
    const json = await apiResp.json();
    response.json(json.currently);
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
    let STRAVA_DATA;
    let changed = false;
    try {
        STRAVA_DATA = JSON.parse(await fsp.readFile("strava-data.json", "utf8"));
        const WEATHER_DATA = JSON.parse(await fsp.readFile("weather-data.json", "utf8"));
        const mostRecentId = STRAVA_DATA.length ? STRAVA_DATA[0].id : null;
        const existingIds = new Set(STRAVA_DATA.map(activity => activity.id));
        const ids = [];
        let found = false;
        for (let page = 1; !found; page++) {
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
        for (let i = ids.length - 1; i >= 0; i--) {
            const activity = await stravaGet(`activities/${ids[i]}`);
            if (activity.id !== ids[i]) throw new Error("Invalid Strava activity response");
            STRAVA_DATA.unshift(activity);
            changed = true;
        }
        if (changed) {
            await fsp.writeFile("strava-data.json.tmp", JSON.stringify(STRAVA_DATA));
            await fsp.rename("strava-data.json.tmp", "strava-data.json");
            changed = false;
        }
        response.json({ strava: STRAVA_DATA, weather: WEATHER_DATA });
    } catch (error) {
        // Preserve successful downloads when a later request hits a limit.
        if (changed) {
            try {
                await fsp.writeFile("strava-data.json.tmp", JSON.stringify(STRAVA_DATA));
                await fsp.rename("strava-data.json.tmp", "strava-data.json");
            } catch (saveError) {
                console.error("Could not save partial Strava update:", saveError.message);
            }
        }
        response.status(error.status || 500).json({ message: error.message, errors: error.details || [] });
    } finally {
        updateInProgress = false;
    }
});

app.get("/getData", async (request, response) => {
    try {
        const STRAVA_DATA = JSON.parse(await fsp.readFile("strava-data.json", "utf8"));
        const WEATHER_DATA = JSON.parse(await fsp.readFile("weather-data.json", "utf8"));
        let analysis;
        try {
            analysis = await readAnalysis();
        } catch (error) {
            console.error("Could not read ID-linked race analysis:", error.message);
            analysis = { analysisByActivityId: {}, analysisInfo: { warning: "Race analysis is unavailable. Check the SQLite database and Python installation." } };
        }
        response.json({
            strava: STRAVA_DATA,
            weather: WEATHER_DATA,
            ...analysis,
        });
    } catch (error) {
        response.status(500).json({ message: "Could not load saved activity data" });
    }
});

app.get("/runCalc/:query", async (request, response) => {
    const res = await fetch("http://www.runworks.com/calculator.php?" + request.params.query);
    const txt = await res.text();
    response.send(txt);
});

app.post("/updateRaceAnalysis", async (request, response) => {
    response.status(409).json({ message: "Legacy positional analysis writes are disabled. ID-based generation is pending." });
});

app.get("/delete/:until", async (request, response) => {
    let until = request.params.until;

    let STRAVA_DATA = JSON.parse(await fsp.readFile("strava-data.json", "utf8"));
    let WEATHER_DATA = JSON.parse(await fsp.readFile("weather-data.json", "utf8"));
    let ANALYSIS_DATA = JSON.parse(await fsp.readFile("race-analysis.json", "utf8"));

    STRAVA_DATA = STRAVA_DATA.slice(until);
    WEATHER_DATA = WEATHER_DATA.slice(until);

    let equiv_del = Math.max(ANALYSIS_DATA.length - WEATHER_DATA.length, 0);

    ANALYSIS_DATA = ANALYSIS_DATA.slice(equiv_del);

    await fsp.writeFile("strava-data.json", JSON.stringify(STRAVA_DATA));
    console.log("Last " + until + " Strava Data Deleted Successfully");

    await fsp.writeFile("weather-data.json", JSON.stringify(WEATHER_DATA));
    console.log("Last " + until + " Weather Data Deleted Successfully");

    await fsp.writeFile("race-analysis.json", JSON.stringify(ANALYSIS_DATA));
    console.log("Last " + equiv_del + " Race Analysis Deleted Successfully");
    response.end();
});

app.get("/reloadAtIndex/:index/:runId", async (request, response) => {
    let index = +request.params.index;
    let runId = +request.params.runId;

    let STRAVA_DATA = JSON.parse(await fsp.readFile("strava-data.json", "utf8"));
    let WEATHER_DATA = JSON.parse(await fsp.readFile("weather-data.json", "utf8"));
    let ANALYSIS_DATA = JSON.parse(await fsp.readFile("race-analysis.json", "utf8"));

    let stravaJson;
    try {
        stravaJson = await stravaGet(`activities/${runId ? runId : STRAVA_DATA[index].id}`);
        if (!stravaJson.id) throw new Error("Invalid Strava activity response");
    } catch (error) {
        return response.status(error.status || 500).json({ message: error.message, errors: error.details || [] });
    }

    let weatherReplace;

    if (stravaJson.start_latlng && stravaJson.start_latlng.length) {
        const weatherResp = await fetch(`https://api.darksky.net/forecast/${process.env.WEATHER_KEY}/${stravaJson.start_latlng[0]},${stravaJson.start_latlng[1]},${new Date(stravaJson.start_date).valueOf() / 1000}`);
        const weatherJson = await weatherResp.json();
        weatherReplace = weatherJson.error ? weatherJson : weatherJson.currently;
    } else {
        weatherReplace = {
            error: "No location data",
        };
    }

    STRAVA_DATA.splice(index, 1);
    STRAVA_DATA = [...STRAVA_DATA.slice(0, index), stravaJson, ...STRAVA_DATA.slice(index)];

    WEATHER_DATA.splice(index, 1);
    WEATHER_DATA = [...WEATHER_DATA.slice(0, index), weatherReplace, ...WEATHER_DATA.slice(index)];

    let analysisIndex = ANALYSIS_DATA.length - STRAVA_DATA.length + index + 1;
    if (analysisIndex > 0) {
        ANALYSIS_DATA = ANALYSIS_DATA.slice(analysisIndex);
    }

    await fsp.writeFile("strava-data.json", JSON.stringify(STRAVA_DATA));
    console.log("Strava Data Reloaded Successfully");

    await fsp.writeFile("weather-data.json", JSON.stringify(WEATHER_DATA));
    console.log("Weather Data Reloaded Successfully");

    await fsp.writeFile("race-analysis.json", JSON.stringify(ANALYSIS_DATA));
    console.log("Last " + analysisIndex + " Race Analysis Deleted Successfully");
    response.json({
        strava: stravaJson,
        weather: weatherReplace,
    });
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
