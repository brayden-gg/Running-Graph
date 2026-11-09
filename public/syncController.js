function createSyncController({ fetch, loadData, onState, setTimer = setInterval, clearTimer = clearInterval }) {
    const state = { busy: false, lastSuccessfulSync: null, connectionRequired: false, message: "Showing saved activities." };
    let polling = false;
    const notify = changes => { Object.assign(state, changes); onState({ ...state }); };

    async function refreshStatus() {
        if (polling) return;
        polling = true;
        try {
            const response = await fetch("/sync-status", { cache: "no-store" });
            const status = await response.json();
            if (!response.ok) throw new Error(status.message || "Could not read sync history");
            const changes = {};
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
        notify({ busy: true, connectionRequired: false, message: "Checking Strava for new activities…" });
        const timer = setTimer(refreshStatus, 1000);
        let completed = false;
        try {
            const response = await fetch("/update", { cache: "no-store" });
            const result = await response.json();
            if (!response.ok) {
                notify({ connectionRequired: response.status === 401 });
                const message = response.status === 401 ? "Connect Strava to sync. Saved activities remain available." :
                    response.status === 429 ? "Strava rate limit reached. Try Sync again after the limit resets." :
                    result.message || "Strava sync failed.";
                // A failed batch can still contain successful saved downloads.
                try { await loadData(); } catch (_) { /* Retain the existing chart. */ }
                notify({ message });
                return;
            }
            completed = true;
            notify({ lastSuccessfulSync: result.lastSuccessfulSync });
            await loadData();
            notify({ message: result.addedActivities ? `Sync complete: ${result.addedActivities} activities added.` : "Sync complete: already up to date." });
        } catch (error) {
            notify({ message: completed ? "Sync completed, but the chart could not reload. Refresh to read saved data." :
                "Could not reach the sync service. Saved activities remain available." });
        } finally {
            clearTimer(timer);
            notify({ busy: false });
        }
    }

    return { run, refreshStatus };
}

if (typeof module !== "undefined") module.exports = { createSyncController };
