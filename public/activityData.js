// Shared with the Node regression tests; no dependency on the DOM.
function prepareActivityData(json) {
    const analyses = json.analysisByActivityId || {};
    return {
        weather: json.weather || [],
        analysisInfo: json.analysisInfo || {},
        strava: json.strava.map((activity, index) => {
            const record = analyses[String(activity.id)];
            const eligible = activity.type === "Run" && activity.workout_type === 1 && record?.activity_id === activity.id;
            return {
                ...activity,
                index,
                // Explicitly replace any legacy analysis carried inside an activity.
                race_analysis: eligible ? record.payload : undefined,
                analysis_status: eligible ? record.status : "missing",
            };
        }),
    };
}

if (typeof module !== "undefined") module.exports = { prepareActivityData };
