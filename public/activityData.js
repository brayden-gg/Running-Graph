// Shared with the Node regression tests; no dependency on the DOM.
function prepareActivityData(json) {
    const analyses = json.analysisByActivityId || {};
    const weatherRecords = json.weatherByActivityId || {};
    return {
        weatherInfo: json.weatherInfo || {},
        analysisInfo: json.analysisInfo || {},
        strava: json.strava.map((activity, index) => {
            const record = analyses[String(activity.id)];
            const eligible = activity.type === "Run" && activity.workout_type === 1 && record?.activity_id === activity.id;
            const weatherRecord = weatherRecords[String(activity.id)];
            const linkedWeather = weatherRecord?.activity_id === activity.id ? weatherRecord : undefined;
            const payload = linkedWeather?.payload;
            const validWeather = linkedWeather?.status === "available" &&
                [payload?.time, payload?.temperature, payload?.apparentTemperature, payload?.humidity, payload?.windSpeed].every(Number.isFinite) &&
                payload.humidity >= 0 && payload.humidity <= 1 && payload.windSpeed >= 0 &&
                payload.units?.temperature === "fahrenheit" && payload.units?.apparentTemperature === "fahrenheit" &&
                payload.units?.humidity === "fraction" && payload.units?.windSpeed === "mph";
            return {
                ...activity,
                index,
                // Explicitly replace any legacy analysis carried inside an activity.
                race_analysis: eligible ? record.payload : undefined,
                analysis_status: eligible ? record.status : "missing",
                analysis_origin: eligible ? record.kind || "recovered" : undefined,
                weather: validWeather ? payload : { error: linkedWeather?.status === "available" ? "Weather data is incomplete or has unexpected units" : payload?.error || "Weather has not been fetched for this activity" },
                weather_status: validWeather ? "available" : linkedWeather?.status === "available" ? "invalid" : linkedWeather?.status || "missing",
                weather_provider: validWeather ? linkedWeather.provider : undefined,
            };
        }),
    };
}

if (typeof module !== "undefined") module.exports = { prepareActivityData };
