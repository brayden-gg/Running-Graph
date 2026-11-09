document.getElementById("graph").width = window.outerWidth - 500;

const SLOW = new Time("9:30");

let points = [];

let data;
let graph;

const form = document.getElementById("form");
let activityType, filterTextInc, filterTextExc, xAxis, yAxis, enableTrendLine;
let xMetric, yMetric, xLabel, yLabel;

function buildControls() {
    form.innerHTML = "";
    activityType = new DropdownMenuElement({
        queryParamName: "activityType", title: "Activity Type",
        optionNames: ["Run", "Ride", "Workout", "Weight Training", "Handcycle", "Alpine Ski", "Rowing", "Walk"],
        optionValues: ["Run", "Ride", "Workout", "WeightTraining", "Handcycle", "AlpineSki", "Rowing", "Walk"], defaultValue: "Run",
    });
    form.appendChild(activityType.createElement());
    filterTextInc = new InputMenuElement({ queryParamName: "filterInc", title: "Include (regex)", defaultValue: "." });
    filterTextExc = new InputMenuElement({ queryParamName: "filterExc", title: "Exclude (regex)", defaultValue: "a^" });
    form.appendChild(filterTextInc.createElement());
    form.appendChild(filterTextExc.createElement());
    const allowed = Object.keys(units).filter(key => units[key].supportedActivityTypes === "all" || units[key].supportedActivityTypes.includes(activityType.value));
    function axis(key, title, defaultValue) {
        const menu = new DropdownMenuElement({ queryParamName: key, title, defaultValue,
            optionNames: allowed.map(name => units[name].title), optionValues: allowed });
        form.appendChild(menu.createElement());
        // Each axis owns its metric options, including when both axes use the same metric.
        const metric = { ...units[menu.value] };
        if (metric.optionNames) {
            const options = new DropdownMenuElement({ ...metric, queryParamName: key + "Dropdown" });
            form.appendChild(options.createElement());
            metric.generate = metric.getGenerate(options.value);
            metric.title += " (" + options.value + ")";
        }
        return { menu, metric };
    }
    const x = axis("x", "X-Axis", "date");
    const y = axis("y", "Y-Axis", "pace");
    xAxis = x.menu; xMetric = x.metric;
    yAxis = y.menu; yMetric = y.metric;
    enableTrendLine = new CheckboxMenuElement({ queryParamName: "trendLine", title: "Enable Trend Lines", defaultValue: "off" });
    form.appendChild(enableTrendLine.createElement());
    xLabel = `${xMetric.title} (${xMetric.symbol})`;
    yLabel = `${yMetric.title} (${yMetric.symbol})`;
}

function redrawChart() {
    if (!data) return;
    try {
        // Validate before destroying the previous chart.
        new RegExp(filterTextInc.value, "i");
        new RegExp(filterTextExc.value, "i");
        makeChart(data);
        showDataStatus();
    } catch (error) {
        showDataStatus(error instanceof SyntaxError ? "Invalid filter expression. The previous chart is still shown." : error.message);
    }
}

function applyControls() {
    const url = new URL(window.location.href);
    for (const name of ["activityType", "filterInc", "filterExc", "x", "y", "xDropdown", "yDropdown", "trendLine"]) url.searchParams.delete(name);
    for (const [name, value] of new FormData(form)) url.searchParams.set(name, value);
    window.history.replaceState(null, "", url);
    buildControls();
    redrawChart();
}

form.addEventListener("change", applyControls);
form.addEventListener("submit", event => { event.preventDefault(); applyControls(); });
window.addEventListener("popstate", () => { buildControls(); redrawChart(); });
buildControls();

function showDataStatus(extra = "") {
    const info = data?.analysisInfo || {};
    const parts = [info.warning];
    if (info.unverified) parts.push(`${info.unverified} race analyses are estimates with inferred inputs; ${info.generated || 0} calculated locally.`);
    if (info.stale) parts.push(`${info.stale} analyses withheld because their activity data changed.`);
    if (info.invalidInputs) parts.push(`${info.invalidInputs} analyses withheld: race distance could not be inferred from the title.`);
    const missing = data?.strava.filter(run => run.type === "Run" && run.workout_type === 1 && !run.race_analysis).length;
    if (missing) parts.push(`${missing} races have no linked analysis.`);
    const weather = data?.weatherInfo || {};
    if (weather.warning) parts.push(weather.warning);
    if (weather.available) parts.push(`Weather linked for ${weather.available} activities.`);
    if (weather.unavailable) parts.push(`${weather.unavailable} activities have no usable historical weather.`);
    if (weather.missing) parts.push(`${weather.missing} activities await weather retrieval.`);
    if (weather.stale) parts.push(`${weather.stale} weather records withheld because the start time or location changed.`);
    if (extra) parts.push(extra);
    document.getElementById("data-status").textContent = parts.filter(Boolean).join(" ");
}

async function loadSavedData() {
    const response = await fetch("/getData");
    if (!response.ok) throw new Error("Could not load saved activity data");
    data = prepareActivityData(await response.json());
    redrawChart();
}

const syncButton = document.getElementById("sync-button");
const connectButton = document.getElementById("connect-button");
const importButton = document.getElementById("import-button");
const analysisButton = document.getElementById("analysis-button");
const weatherButton = document.getElementById("weather-button");
let savedDataLoaded = false;
const sync = createSyncController({
    fetch: (...args) => fetch(...args), loadData: loadSavedData,
    onState(state) {
        const weatherRunning = state.weatherStarting || state.weatherStatus?.phase === "running" || state.analysisStarting || state.analysisStatus?.phase === "running";
        syncButton.disabled = !savedDataLoaded || state.busy || state.importBusy || weatherRunning;
        syncButton.textContent = state.busy ? "Syncing…" : state.pendingSync ? "Resume Sync" : "Sync Strava";
        connectButton.hidden = !state.connectionRequired;
        const activityImport = state.activityImport;
        importButton.hidden = !activityImport || !["failed", "pending"].includes(activityImport.phase);
        importButton.disabled = state.busy || state.importBusy || weatherRunning;
        document.getElementById("import-status").textContent = !activityImport ? "" : activityImport.phase === "current"
            ? ` Saved activity file imported (${activityImport.imported_activities} activities).`
            : activityImport.phase === "running" ? " Activity import: running…"
            : activityImport.phase === "pending" ? " Activity import is pending; downloads are saved."
            : " Activity import failed; downloads are saved. Retry the import.";
        const weather = state.weatherStatus;
        weatherButton.hidden = !weather || !["pending", "failed"].includes(weather.phase);
        weatherButton.disabled = state.busy || state.importBusy || weatherRunning || activityImport?.phase !== "current";
        weatherButton.textContent = weather?.phase === "failed" ? "Retry Weather" : "Resume Weather";
        document.getElementById("weather-job-status").textContent = !weather ? "" : weather.phase === "running"
            ? ` Weather: processing${weather.progress ? " (" + weather.progress.processed + " this batch)" : ""}…`
            : weather.phase === "current" ? ` Weather for saved activities: ${weather.cached?.available || 0} available, ${weather.cached?.unavailable || 0} unavailable; none pending.`
            : weather.phase === "pending" ? ` Weather: ${weather.pending} activities pending.`
            : weather.phase === "waiting_import" ? " Weather: waiting for activity import."
            : " Weather processing stopped; completed results are saved. Retry when ready.";
        const analysis = state.analysisStatus;
        analysisButton.hidden = !analysis || !["pending", "failed"].includes(analysis.phase);
        analysisButton.disabled = state.busy || state.importBusy || weatherRunning || activityImport?.phase !== "current" || weather?.phase !== "current";
        analysisButton.textContent = analysis?.phase === "failed" ? "Retry Analysis" : "Resume Analysis";
        document.getElementById("analysis-job-status").textContent = !analysis ? "" : analysis.phase === "running"
            ? " Analysis: calculating saved races…"
            : ["current", "blocked", "pending"].includes(analysis.phase)
                ? ` Analysis for saved races: ${analysis.cached || 0} calculated, ${analysis.pending || 0} pending, ${analysis.blocked?.length || 0} need input review.`
            : analysis.phase === "waiting_weather" ? " Analysis: waiting for weather processing."
            : analysis.phase === "source_missing" ? " Analysis: pinned calculator source is missing or modified; see docs/analysis.md."
            : " Analysis processing stopped; completed results are saved. Retry when ready.";
        document.getElementById("sync-status").textContent = state.message;
        document.getElementById("last-sync").textContent = state.lastSuccessfulSync
            ? ` Last successful sync: ${new Date(state.lastSuccessfulSync).toLocaleString()}` : " No successful sync recorded yet.";
    },
});
syncButton.addEventListener("click", () => sync.run());
importButton.addEventListener("click", () => sync.runImport());
analysisButton.addEventListener("click", () => sync.runAnalysis());
weatherButton.addEventListener("click", () => sync.runWeather());
connectButton.addEventListener("click", async () => {
    try {
        const response = await fetch("/config");
        if (!response.ok) throw new Error("Could not read Strava connection settings");
        const config = await response.json();
        const url = new URL("https://www.strava.com/oauth/authorize");
        url.search = new URLSearchParams({ client_id: config.client_id, response_type: "code",
            redirect_uri: new URL("exchange_token.html", window.location.href).href.split("?")[0],
            approval_prompt: "auto", scope: "activity:read_all" });
        window.location.assign(url.href);
    } catch (error) {
        document.getElementById("sync-status").textContent = error.message;
    }
});
(async () => {
    try {
        await loadSavedData();
        savedDataLoaded = true;
        syncButton.disabled = false;
        document.getElementById("sync-status").textContent = "Showing saved activities. Use Sync Strava to check for updates.";
        await sync.refreshStatus();
    } catch (error) {
        document.getElementById("sync-status").textContent = error.message;
    }
})();

function makeChart(data) {
    if (graph) graph.destroy();
    points = [];
    let stravaData = data.strava.filter(e => e?.name?.match(new RegExp(filterTextInc.value, "i")) && !e?.name?.match(new RegExp(filterTextExc.value, "i")));

    console.log(xAxis.value, yAxis.value);

    let labels = [];

    for (let i = 0; i < stravaData.length; i++) {
        const run = stravaData[i];
        const weather = run.weather;

        let xs = xMetric.generate(run, weather);
        let ys = yMetric.generate(run, weather);

        let category = run.workout_type || 10;

        xs = xs instanceof Array ? xs : [xs];
        ys = ys instanceof Array ? ys : [ys];

        for (let x of xs) {
            for (let y of ys) {
                if (x !== undefined && y !== undefined && run.type == activityType.value) {
                    if (!points[category]) {
                        points[category] = [];
                    }
                    points[category].push({ x, y, run, weather });
                    labels.push(run.name);
                }
            }
        }
    }

    let ctx = document.getElementById("graph").getContext("2d");

    let workoutTypes = [
        {
            name: activityType.value,
            color: "rgba(28, 200, 28, 0.4)",
            radius: activityType.value == "Run" ? 3 : 6,
            typeNumber: 10,
        },
        {
            name: "Long Run",
            color: "rgba(28, 28, 200, 0.45)",
            radius: 5,
            typeNumber: 2,
        },
        {
            name: "Workout",
            color: "rgba(200, 0, 200, 0.6)",
            radius: 6,
            typeNumber: 3,
        },
        {
            name: "Race",
            color: "rgba(255, 28, 28, 0.6)",
            radius: 8,
            typeNumber: 1,
        },

        // {
        //     name: "Also Ride?",
        //     color: "rgba(191, 239, 255, 0.6)", //"rgba(28, 200, 28, 0.4)", //
        //     radius: 5,
        //     typeNumber: 10,
        // },
        {
            name: "Workout",
            color: "rgba(200, 0, 200, 0.6)",
            radius: 7,
            typeNumber: 12,
        },
    ];

    let datasets = [];

    for (let type of workoutTypes) {
        if (points[type.typeNumber]) {
            datasets.push({
                label: type.name,
                data: points[type.typeNumber],
                backgroundColor: type.color,
                pointRadius: type.radius,
                pointHoverRadius: 7,
                trendlineLinear:
                    enableTrendLine.value == "on" && points[type.typeNumber].length > 1
                        ? {
                              style: type.color,
                              lineStyle: "solid",
                              width: 4,
                          }
                        : undefined,
            });
        }
    }

    graph = new Chart(ctx, {
        type: "scatter",

        data: {
            labels: labels,
            datasets,
        },
        options: {
            tooltips: {
                bodyFontSize: 15,
                callbacks: {
                    label: (tooltipItem, data) => {
                        let run = data.datasets[tooltipItem.datasetIndex].data[tooltipItem.index].run;
                        let xLabel = xMetric.display(tooltipItem.xLabel);
                        let yLabel = yMetric.display(tooltipItem.yLabel);

                        if (yAxis.value == "race_split_times") {
                            let sameRun = data.datasets[tooltipItem.datasetIndex].data.filter(e => e.run.id == run.id && e.y < tooltipItem.yLabel);
                            if (sameRun.length) {
                                let lastSplit = tooltipItem.yLabel - sameRun.reduce((p, c) => (c.y > p ? c.y : p), 0);
                                yLabel += " - " + Time.stringify(lastSplit, 1);
                            }
                        }

                        return `${run.name}: (${xLabel}, ${yLabel})`;
                    },
                },
            },
            scales: {
                xAxes: [
                    {
                        type: "linear",
                        position: "bottom",
                        scaleLabel: {
                            display: true,
                            labelString: xLabel,
                        },
                        ticks: {
                            callback: val => xMetric.display(val),
                            maxRotation: 0,
                            minRotation: 0,
                            autoskip: true,
                            // beginAtZero: true
                        },
                    },
                ],
                yAxes: [
                    {
                        scaleLabel: {
                            display: true,
                            labelString: yLabel,
                        },
                        ticks: {
                            callback: val => yMetric.display(val),
                        },
                    },
                ],
            },
            title: {
                display: true,
                text: `Visualizing ${activityType.value} Data: ${xMetric.title} vs. ${yMetric.title}`,
                fontSize: 60,
            },
            responsive: false,
            plugins: {
                zoom: {
                    pan: {
                        enabled: true,
                        mode: "x",
                        speed: 10,
                        threshold: 10,
                    },
                    zoom: {
                        enabled: true,
                        mode: "x",
                    },
                },
            },
        },
    });

    graph.options.plugins.zoom.pan.rangeMin = {
        x: graph.scales["x-axis-1"].min,
    };
    graph.options.plugins.zoom.pan.rangeMax = {
        x: graph.scales["x-axis-1"].max,
    };
    graph.options.plugins.zoom.zoom.rangeMin = {
        x: graph.scales["x-axis-1"].min,
    };
    graph.options.plugins.zoom.zoom.rangeMax = {
        x: graph.scales["x-axis-1"].max,
    };

    document.getElementById("graph").onclick = async function (evt) {
        let activePoint = graph.getElementAtEvent(evt);
        if (activePoint[0]) {
            let chartData = activePoint[0]._chart.config.data;
            let category = activePoint[0]._datasetIndex;
            let idx = activePoint[0]._index;

            let { run, weather } = chartData.datasets[category].data[idx];

            console.log(run, weather, activePoint[0]);

            let widget = document.getElementById("widget");

            let splits_tag = "";
            let dots = false;
            let splits = run.laps;
            if (splits && splits.length > 1) {
                if (run.splits_standard && splits.length <= 1) {
                    splits = run.splits_standard;
                }
                let show = splits.filter(e => {
                    let pace = calcPace(e.distance, e.moving_time);
                    return run.workout_type != 3 || pace < SLOW; //only dont't show it if it's a workout AND the pace is too slow
                });
                for (let i = 0; i < show.length; i++) {
                    let s = show[i];
                    let pace = calcPace(s.distance, s.moving_time);
                    if (weather.error || i < 5 || i > show.length - 6 || show.length < 11) {
                        splits_tag += `<p class = "run split"> ${run.workout_type != 3 && run.workout_type != 1 ? "Lap " + (i + 1) + " - " : ""}
                                    ${(s.distance / 1609.34).toFixed(1)} Mi - ${run.workout_type == 3 || run.workout_type == 1 ? " Time: " + units.elapsed_time.display(s.elapsed_time, 1) + " - " : ""}
                                    ${pace.toString()} min/mi</p>`;
                    } else if (!dots) {
                        splits_tag += `<p class = "run split"> ... </p>`;
                        dots = true;
                    }
                }
            }

            let combinedDescription = (run.description || "") + "\n" + (run.private_note || "");

            widget.innerHTML = `
                                <iframe title="Strava activity" height="${!weather.error ? 300 : 131}" width="390" frameborder='0' allowtransparency='true' scrolling='no'    style="float: left; margin: 0px; margin-right: 50px; border-radius: 10px" src='https://strava-embeds.com/activity/${run.id}'></iframe>
                                ${
                                    !weather.error
                                        ? `
                                <div style="border-bottom: 1px solid #666; height: 400px; background-color: rgba(255, 255, 255, 0);" >
                                        <div style="float: left; text-align: center; width: 133px;"> 
                                                <h1 class="run stat" >&nbsp;${weather.temperature.toFixed(0)}&deg; </h1>
                                                <p class="run " style="margin-top: 0px">Temperature</p>
                                        </div>
                                        <div style="float: left; text-align: center; width: 133px;"> 
                                                <h1 class="run stat">&nbsp;${weather.apparentTemperature.toFixed(0)}&deg; </h1>
                                                <p class="run " style="margin-top: 0px">Feels Like</p>
                                        </div>
                                        <div style= "float: left; text-align: center; width: 133px;"> 
                                                <h1 class="run stat">&nbsp;${(weather.humidity * 100).toFixed(0)}%</h1>
                                                <p class= "run" style="margin-top: 0px">Humidity</p>
                                        </div>
                                </div>
                                `
                                        : ""
                                }
                                <p id="weather-status" class="run split" style="clear: both; text-align: center"></p>
                                ${run.workout_type == 1 ? `<p class="run split" style="clear: both; text-align: center">${run.race_analysis ? "Race analysis is an estimate; inferred inputs need review." : "No linked race analysis available."}</p>` : ""}
                                <div id="not-analysis">
                                ${
                                    combinedDescription
                                        ? `
                                <div style="float: left; width: ${!weather.error && splits_tag ? 200 : 400}px; text-align: center; margin-top: 10px">
                                        <p class="run split"><b>Description:</b></p>
                                        <p class="run split" style="margin-left: 10px; margin-right: 10px; text-align: center">${combinedDescription.replace(/\n/g, "<br>")}</p>
                                </div>`
                                        : ""
                                }
                                ${
                                    splits_tag
                                        ? `
                                <div style="float: left; width: ${combinedDescription && !weather.error ? 200 : 400}px; text-align: center; margin-top: 10px">
                                        <p class="run split"><b>Splits: </b></p>
                                        ${splits_tag}
                                </div>`
                                        : ""
                                }
                        </div>
                                ${
                                    run.workout_type == 1 && run.race_analysis
                                        ? `
                                        <div id="race-analysis" style="float: left; width: 400px; text-align: center; margin-top: 10px; display: none;">
                                            <div style="float: left; width: 400px; text-align: center; margin-top: 0px;">
                                                <b>
                                                    <p class="run split" id="predicted-distance-time"></p>
                                                </b>
                                            </div>
                                            <div style="float: left; width: 200px; text-align: center; margin-top: 0px;">
                                                    <p class="run split"><b>Adjusted for Flat Course:</b></p>
                                                    <p id="flat-course" class="run split"></p>
                                                    <br>
                                                    <p class="run split"><b>Adjusted for Hilly Course:</b></p>
                                                    <p id="hilly-course" class="run split"></p>
                                                    <p class="run split"><input value="68" type="number" id="hills" style="width: 45px"></input>ft Elevation Gain</p>
                                                    
                                            </div>
                                            <div style="float: left; width: 200px; text-align: center; margin-top: 0px;">

                                                    <p class="run split"><b id="eqTimesTitle">Equivalent Times: </b></p>
                                                    <div id="equivalent-times"></div>
                                                    <button id="defaultEqButton">Default</button>
                                                    <button id="flatEqButton" style: "margin-left: 10px; margin-right: 10px">Flat</button>
                                                    <button id="hillsEqButton">Hills</button>
                                            </div>

                                        </div>
                                        <div id = "button-container"style="float: ${splits_tag ? "right" : "left"}; width: ${splits_tag ? "200" : "400"}px; text-align: center; margin-top: 5px;">
                                            <button id="analysis-toggle-button" style="display: block; margin: auto" onclick="toggleAnalysis()">View Race Analysis</button>
                                        </div>
                                        
                                `
                                        : ""
                                }
                                `;

            document.getElementById("weather-status").textContent = weather.error ||
                `Open-Meteo / ERA5 estimate at ${new Date(weather.time * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC (hour at or before start).`;

            if (run.workout_type == 1 && run.race_analysis) {
                let predictedRun = {
                    ...run,
                    elapsed_time: run.race_analysis.original.elapsed_time,
                    distance: run.race_analysis.original.distance,
                };

                document.getElementById("predicted-distance-time").innerText = predictedRun.distance + "m: " + units.elapsed_time.display(predictedRun.elapsed_time, 2);

                setEquivalentTimes(predictedRun, "equivalent_times");

                let flatPara = document.getElementById("flat-course");
                let hillyPara = document.getElementById("hilly-course");
                let hillInput = document.getElementById("hills");
                flatPara.innerText = units.elapsed_time.display(run.race_analysis.toFlat, 1);
                hillyPara.innerText = Number.isFinite(run.race_analysis.toHilly)
                    ? units.elapsed_time.display(run.race_analysis.toHilly, 1) : "Choose climbing to calculate";

                let defaultEqButton = document.getElementById("defaultEqButton");
                let flatEqButton = document.getElementById("flatEqButton");
                let hillsEqButton = document.getElementById("hillsEqButton");
                let hillsInput = document.getElementById("hills");

                if (hillsInput) {
                    defaultEqButton.onclick = () => setEquivalentTimes(predictedRun, "equivalent_times");
                    flatEqButton.onclick = () => setEquivalentTimes(predictedRun, "flat_equivalent");

                    hillsEqButton.onclick = () => recalculateHills(predictedRun);

                    hillsInput.onchange = () => recalculateHills(predictedRun);
                }
            }
        }
    };
}

function calcPace(meters, seconds) {
    let miles = meters / 1609.34;
    return new Time(seconds / miles);
}

function toggleAnalysis() {
    let hideElt = document.getElementById("not-analysis");
    let analysis = document.getElementById("race-analysis");
    let btn = document.getElementById("analysis-toggle-button");
    let btnDiv = document.getElementById("button-container");
    if (hideElt.style.display == "none") {
        hideElt.style.display = "";
        analysis.style.display = "none";
        btn.innerText = "View Race Analysis";
        btnDiv.style.float = "right";
    } else {
        hideElt.style.display = "none";
        analysis.style.display = "";
        btn.innerText = "Hide Race Analysis";
        btnDiv.style.float = "left";
        btnDiv.style.width = "400px";
    }
}

function predictDistance(run) {
    // use run distance + title to predict race distance
    let nameMatches = commonEvents.map(event => event.names.filter(name => new RegExp(name, "i").exec(run.name)));
    if (run.distance === 0) {
        // Manual entries have no GPS distance: use title matches alone.
        // An absent or tied match supplies no race distance.
        const scores = nameMatches.map(matches => matches.length);
        const best = Math.max(...scores);
        const candidates = commonEvents.filter((event, i) => scores[i] === best);
        return best > 0 && candidates.length === 1 ? candidates[0].distance : undefined;
    }
    let distanceError = commonEvents.map(event => Math.abs(event.distance - run.distance) / run.distance);

    const smallTolorance = 0.035;
    const bigTolorance = 0.06;

    let probabilities = [];

    for (let i = 0; i < commonEvents.length; i++) {
        let sum = 0;
        sum += nameMatches[i].length * 4;
        // sum += distanceError[i] == Math.min(...distanceError);
        sum += (distanceError[i] <= bigTolorance) * 1;
        sum += (distanceError[i] <= smallTolorance) * 3;
        sum -= distanceError[i] / 10;
        probabilities[i] = sum * sum;
    }
    if (run.distance >= Math.max(...commonEvents.map(e => e.distance))) {
        return Math.max(...commonEvents.map(e => e.distance));
    }

    let highestIndex = probabilities.reduce((p, c, i, arr) => (c >= arr[p] ? i : p), 0);
    let sum = probabilities.reduce((p, c) => p + c);
    if (sum < 0.9) {
        return run.distance;
    }

    return commonEvents[highestIndex].distance;
}

function predictDistance_workout(run, splitDistance) {
    // use run distance + title + description to predict workout distances
    let nameMatches = commonEvents.map(event => event.names.filter(name => new RegExp(name, "i").exec(run.name)));
    let distanceError = splitDistance ? commonEvents.map(event => Math.abs(event.distance - splitDistance) / splitDistance) : null;

    const smallTolorance = 0.035;
    const bigTolorance = 0.06;

    let probabilities = [];

    for (let i = 0; i < commonEvents.length; i++) {
        let sum = 0;
        sum += nameMatches[i].length * 4;
        // sum += distanceError[i] == Math.min(...distanceError);
        if (distanceError) {
            sum += (distanceError[i] <= bigTolorance) * 1;
            sum += (distanceError[i] <= smallTolorance) * 3;
            sum -= distanceError[i] / 10;
        }

        probabilities[i] = sum;
    }

    // console.log(probabilities)
    if (splitDistance >= Math.max(...commonEvents.map(e => e.distance))) {
        return Math.max(...commonEvents.map(e => e.distance));
    }

    let highestIndex = probabilities.reduce((p, c, i, arr) => (c >= arr[p] ? i : p), 0);
    let sum = probabilities.reduce((p, c) => p + c);
    if (sum <= 1) {
        return splitDistance;
    }

    return commonEvents[highestIndex].distance;
}

function predictTime(run) {
    // use run title + description to get race time
    let original = run.elapsed_time;
    let combinedDescription = (run.description || "") + (run.private_note || "");
    let captured = combinedDescription.match(/(?:\d+\:){0,3}\d+(?:\.\d+)?/g) || [];
    let best = Infinity;
    for (let c of captured) {
        let t = new Time(c);
        best = Math.abs(original - best) < Math.abs(original - t) ? best : t;
    }

    if (Math.abs((original - best) / best) < 0.15 && best != Infinity) {
        return best;
    }
    return original;
}

function setEquivalentTimes(run, mode) {
    // get equivilant race times based on dist., hills or  temp
    let eq = run.race_analysis?.[mode];
    let eqDiv = document.getElementById("equivalent-times");

    let title = document.getElementById("eqTimesTitle");

    switch (mode) {
        case "equivalent_times":
            title.innerText = "Equivalent Race Times";
            break;
        case "flat_equivalent":
            title.innerText = "Equivalent Race Times (Flat)";
            break;
        case "hills_equivalent":
            title.innerText = "Equivalent Race Times (Hills)";
            break;
    }

    let eqText = eq ? "" : "No linked results available.";
    for (let t in eq) {
        if (equivDistances.includes(t)) {
            eqText += `<p class="run split" style="width: 90px; float: left">${t}</p><p class="run split" style="width: 90px; float: left">${units.elapsed_time.display(eq[t], 1)}</p>`;
        }
    }

    eqDiv.innerHTML = eqText;
}

async function recalculateHills(run) {
    const hillyPara = document.getElementById("hilly-course");
    const hillInput = document.getElementById("hills");
    const hills = Number(hillInput.value);
    if (!Number.isFinite(hills) || hills < 0 || hills > 100000) {
        hillyPara.textContent = "Enter climbing between 0 and 100,000 ft";
        return;
    }
    hillyPara.textContent = "Calculating locally…";
    try {
        const response = await fetch(`/analysis/${run.id}/hills/${hills}`);
        const result = await response.json();
        if (!response.ok) throw new Error(result.message || "Calculation failed");
        if (document.getElementById("hills") !== hillInput || Number(hillInput.value) !== hills) return;
        hillyPara.textContent = units.elapsed_time.display(result.payload.toHilly, 1);
        setEquivalentTimes({ race_analysis: result.payload }, "hills_equivalent");
    } catch (error) {
        if (document.getElementById("hills") === hillInput) hillyPara.textContent = error.message;
    }
}

async function recalculate(until) {
    await fetch("/delete/" + until);
    console.log("deleted");
    await fetch("/update");
    console.log("updated");
}

async function reloadAtIndex(index, id) {
    id = id || data.strava[index].id;
    await fetch("/reloadAtIndex/" + index + "/" + id);
    console.log("Reloaded");
}

// function analyzeWorkout(run) {
//     //let nameMatches = commonEvents.map(event => event.names.filter(name => new RegExp(name, "i").exec(run.name)));

// }
