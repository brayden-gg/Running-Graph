function createSyncController({ fetch, loadData, onState, setTimer = setInterval, clearTimer = clearInterval }) {
    const state = { busy: false, importBusy: false, weatherStarting: false, weatherStatus: null, analysisStarting: false, analysisStatus: null, activityImport: null, lastSuccessfulSync: null, connectionRequired: false, pendingSync: null, message: "Showing saved activities." };
    let polling = false;
    let operation = 0;
    let backgroundTimer = null;
    const notify = changes => {
        Object.assign(state, changes);
        if ((state.weatherStatus?.phase === "running" || state.analysisStatus?.phase === "running") && backgroundTimer === null) backgroundTimer = setTimer(refreshStatus, 1000);
        if (state.weatherStatus?.phase !== "running" && state.analysisStatus?.phase !== "running" && backgroundTimer !== null) { clearTimer(backgroundTimer); backgroundTimer = null; }
        onState({ ...state });
    };
    const processingBackground = () => state.weatherStarting || state.weatherStatus?.phase === "running" || state.analysisStarting || state.analysisStatus?.phase === "running";

    async function refreshStatus() {
        if (polling) return;
        polling = true;
        const revision = operation;
        try {
            const response = await fetch("/sync-status", { cache: "no-store" });
            const status = await response.json();
            if (revision !== operation) return;
            if (!response.ok) throw new Error(status.message || "Could not read sync history");
            const changes = {};
            if (status.activityImport) changes.activityImport = status.activityImport;
            const weatherFinished = state.weatherStatus?.phase === "running" && status.weatherStatus && status.weatherStatus.phase !== "running";
            const analysisFinished = state.analysisStatus?.phase === "running" && status.analysisStatus && status.analysisStatus.phase !== "running";
            if (status.analysisStatus) changes.analysisStatus = status.analysisStatus;
            if (status.weatherStatus) changes.weatherStatus = status.weatherStatus;
            if ("pendingSync" in status) changes.pendingSync = status.pendingSync;
            if (!state.busy && status.pendingSync) changes.message = "Saved sync progress is available. Use Resume Sync to continue.";
            if (status.lastSuccessfulSync && (!state.lastSuccessfulSync || Date.parse(status.lastSuccessfulSync) >= Date.parse(state.lastSuccessfulSync))) {
                changes.lastSuccessfulSync = status.lastSuccessfulSync;
            }
            if (state.busy && status.progress) {
                changes.message = status.progress.phase === "importing" ? "Importing saved activities…" : status.progress.phase === "downloading"
                    ? `Downloading activities: ${status.progress.completed} of ${status.progress.total}…`
                    : `Checking Strava activities (page ${status.progress.page})…`;
            }
            notify(changes);
            if (weatherFinished || analysisFinished) {
                try { await loadData(); } catch (_) { /* Retain the existing chart if refresh fails. */ }
            }
        } catch (error) {
            if (!state.busy) notify({ message: `${error.message}. Saved activities remain available.` });
        } finally {
            polling = false;
        }
    }

    async function run() {
        if (state.busy || state.importBusy || processingBackground()) return;
        operation++;
        notify({ busy: true, connectionRequired: false, message: "Checking Strava for new activities…" });
        const timer = setTimer(refreshStatus, 1000);
        let completed = false;
        let batchSaved = false;
        try {
            const response = await fetch("/update", { cache: "no-store" });
            const result = await response.json();
            if (!response.ok) {
                notify({ connectionRequired: response.status === 401, pendingSync: result.resume || state.pendingSync,
                    activityImport: result.activityImport || state.activityImport, analysisStatus: result.analysisStatus || state.analysisStatus, weatherStatus: result.weatherStatus || state.weatherStatus });
                const message = response.status === 401 ? "Connect Strava to sync. Saved activities remain available." :
                    response.status === 429 ? `Strava rate limit reached. Progress is saved.${result.resume?.retryAt ? " Resume after " + new Date(result.resume.retryAt).toLocaleString() + "." : " Resume after the limit resets."}` :
                    result.message || "Strava sync failed.";
                // A failed batch can still contain successful saved downloads.
                try { await loadData(); } catch (_) { /* Retain the existing chart. */ }
                notify({ message });
                return;
            }
            completed = !result.pending;
            batchSaved = true;
            notify({ lastSuccessfulSync: result.lastSuccessfulSync || state.lastSuccessfulSync,
                pendingSync: result.pending ? result.resume : null, activityImport: result.activityImport || state.activityImport });
            if (result.weatherStatus) notify({ weatherStatus: result.weatherStatus });
            if (result.analysisStatus) notify({ analysisStatus: result.analysisStatus });
            await loadData();
            notify({ message: result.pending ? `Batch saved${result.addedActivities ? ": " + result.addedActivities + " activities added" : ""}. Use Resume Sync to continue.` :
                result.addedActivities ? `Sync complete: ${result.addedActivities} activities added.` : "Sync complete: no new activities found in this sync window." });
        } catch (error) {
            notify({ message: batchSaved ? (completed ? "Sync completed, but the chart could not reload. Refresh to read saved data." :
                "Batch saved, but the chart could not reload. Refresh, then use Resume Sync.") :
                "Could not reach the sync service. Saved activities remain available." });
        } finally {
            operation++;
            clearTimer(timer);
            notify({ busy: false });
        }
    }

    async function runImport() {
        if (state.busy || state.importBusy || processingBackground()) return;
        operation++;
        notify({ importBusy: true, activityImport: { phase: "running" }, message: "Importing saved activities…" });
        let imported = false;
        try {
            const response = await fetch("/import-activities", { method: "POST" });
            const result = await response.json();
            notify({ activityImport: result.activityImport || { phase: "failed" }, analysisStatus: result.analysisStatus || state.analysisStatus, weatherStatus: result.weatherStatus || state.weatherStatus });
            if (!response.ok) throw new Error(result.activityImport?.message || result.message || "Activity import failed. Downloads remain saved.");
            imported = true;
            await loadData();
            notify({ message: result.activityImport.added_activities
                ? `Activity import complete: ${result.activityImport.added_activities} new activities.` : "Saved activity file is already imported." });
        } catch (error) {
            notify({ ...(imported ? {} : { activityImport: { phase: "failed", message: error.message } }),
                message: imported ? "Activity import completed, but the chart could not reload. Refresh to read saved data." : error.message });
        } finally {
            operation++;
            notify({ importBusy: false });
        }
    }

    async function runWeather() {
        if (state.busy || state.importBusy || processingBackground()) return;
        operation++;
        notify({ weatherStarting: true });
        try {
            const response = await fetch("/process-weather", { method: "POST" });
            const result = await response.json();
            if (!response.ok) throw new Error(result.message || result.weatherStatus?.message || "Weather processing could not start");
            notify({ weatherStatus: result.weatherStatus, analysisStatus: result.analysisStatus || state.analysisStatus });
        } catch (error) {
            notify({ weatherStatus: { phase: "failed", message: error.message } });
        } finally {
            operation++;
            notify({ weatherStarting: false });
        }
    }

    async function runAnalysis() {
        if (state.busy || state.importBusy || processingBackground()) return;
        operation++;
        notify({ analysisStarting: true });
        try {
            const response = await fetch("/process-analysis", { method: "POST" });
            const result = await response.json();
            if (!response.ok) throw new Error(result.message || result.analysisStatus?.message || "Analysis processing could not start");
            notify({ analysisStatus: result.analysisStatus });
        } catch (error) {
            notify({ analysisStatus: { phase: "failed", message: error.message } });
        } finally {
            operation++;
            notify({ analysisStarting: false });
        }
    }

    return { run, runImport, runWeather, runAnalysis, refreshStatus };
}

if (typeof module !== "undefined") module.exports = { createSyncController };
