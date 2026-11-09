function createSyncController({ fetch, loadData, onState, setTimer = setInterval, clearTimer = clearInterval }) {
    const state = { busy: false, lastSuccessfulSync: null, connectionRequired: false, pendingSync: null, message: "Showing saved activities." };
    let polling = false;
    let operation = 0;
    const notify = changes => { Object.assign(state, changes); onState({ ...state }); };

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
            if ("pendingSync" in status) changes.pendingSync = status.pendingSync;
            if (!state.busy && status.pendingSync) changes.message = "Saved sync progress is available. Use Resume Sync to continue.";
            if (status.lastSuccessfulSync && (!state.lastSuccessfulSync || Date.parse(status.lastSuccessfulSync) >= Date.parse(state.lastSuccessfulSync))) {
                changes.lastSuccessfulSync = status.lastSuccessfulSync;
            }
            if (state.busy && status.progress) {
                changes.message = status.progress.phase === "downloading"
                    ? `Downloading activities: ${status.progress.completed} of ${status.progress.total}…`
                    : `Checking Strava activities (page ${status.progress.page})…`;
            }
            notify(changes);
        } catch (error) {
            if (!state.busy) notify({ message: `${error.message}. Saved activities remain available.` });
        } finally {
            polling = false;
        }
    }

    async function run() {
        if (state.busy) return;
        operation++;
        notify({ busy: true, connectionRequired: false, message: "Checking Strava for new activities…" });
        const timer = setTimer(refreshStatus, 1000);
        let completed = false;
        let batchSaved = false;
        try {
            const response = await fetch("/update", { cache: "no-store" });
            const result = await response.json();
            if (!response.ok) {
                notify({ connectionRequired: response.status === 401, pendingSync: result.resume || state.pendingSync });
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
                pendingSync: result.pending ? result.resume : null });
            await loadData();
            notify({ message: result.pending ? `Batch saved${result.addedActivities ? ": " + result.addedActivities + " activities added" : ""}. Use Resume Sync to continue.` :
                result.addedActivities ? `Sync complete: ${result.addedActivities} activities added.` : "Sync complete: already up to date." });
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

    return { run, refreshStatus };
}

if (typeof module !== "undefined") module.exports = { createSyncController };
