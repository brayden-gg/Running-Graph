// Activity previews use saved data; opening one never calls the Strava API.
const previewEscape = value => String(value ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

function decodeActivityRoute(encoded) {
    if (typeof encoded !== "string" || encoded.length > 1000000) return [];
    let index = 0, latitude = 0, longitude = 0;
    const points = [];
    function delta() {
        let result = 0, shift = 0, byte;
        do {
            if (index >= encoded.length || shift > 30) throw new Error("Invalid route");
            byte = encoded.charCodeAt(index++) - 63;
            if (byte < 0 || byte > 63) throw new Error("Invalid route");
            result |= (byte & 31) << shift;
            shift += 5;
        } while (byte >= 32);
        return result & 1 ? ~(result >>> 1) : result >>> 1;
    }
    try {
        while (index < encoded.length) {
            latitude += delta(); longitude += delta();
            const point = [latitude / 100000, longitude / 100000];
            if (Math.abs(point[0]) > 90 || Math.abs(point[1]) > 180) return [];
            points.push(point);
        }
    } catch (_) { return []; }
    return points.length > 1 ? points : [];
}

function activityPhotoUrls(activity) {
    // Different URL sizes of the primary image are one photo, not a gallery.
    const photos = Array.isArray(activity.photos) ? activity.photos : [activity.photos?.primary];
    const urls = photos.filter(Boolean).filter(photo => !photo.media_type || photo.media_type === 1 || photo.media_type === "photo")
        .map(photo => Object.entries(photo.urls || {}).sort((a, b) => Number(b[0]) - Number(a[0]))
            .map(([, url]) => url).find(url => {
                try { return new URL(url).protocol === "https:"; } catch (_) { return false; }
            })).filter(Boolean);
    return [...new Set(urls)];
}

function activityPreviewModel(activity) {
    const distance = Number.isFinite(activity.distance) && activity.distance >= 0 ? activity.distance / 1609.344 : null;
    const seconds = Number.isFinite(activity.moving_time) && activity.moving_time > 0 ? activity.moving_time : activity.elapsed_time;
    function duration(value) {
        if (!Number.isFinite(value) || value < 0) return "—";
        value = Math.round(value);
        return value >= 3600 ? `${Math.floor(value / 3600)}:${String(Math.floor(value / 60) % 60).padStart(2, "0")}:${String(value % 60).padStart(2, "0")}` : `${Math.floor(value / 60)}:${String(value % 60).padStart(2, "0")}`;
    }
    const date = new Date(activity.start_date_local || activity.start_date);
    const localDate = activity.start_date_local ? { timeZone: "UTC" } : {};
    const summaryRoute = decodeActivityRoute(activity.map?.summary_polyline);
    return {
        title: activity.name || "Untitled activity", type: activity.sport_type || activity.type || "Activity",
        date: Number.isFinite(date.getTime()) ? date.toLocaleString(undefined, { ...localDate, month: "long", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" }) : "Date unavailable",
        distance: distance === null ? "—" : distance.toFixed(2), duration: duration(seconds),
        timeLabel: activity.moving_time > 0 ? "Moving time" : "Elapsed time",
        pace: distance > 0 && seconds > 0 ? duration(seconds / distance) : "—",
        elevation: Number.isFinite(activity.total_elevation_gain) ? `${Math.round(activity.total_elevation_gain * 3.28084)} ft gain` : null,
        photos: activityPhotoUrls(activity),
        route: summaryRoute.length ? summaryRoute : decodeActivityRoute(activity.map?.polyline),
        href: Number.isSafeInteger(activity.id) && activity.id > 0 ? `https://www.strava.com/activities/${activity.id}` : null,
    };
}

function activityPreviewMarkup(activity, weather) {
    const model = activityPreviewModel(activity);
    const e = previewEscape;
    const route = model.route.length > 1;
    const media = route || model.photos.length > 0;
    const buttons = (route ? '<button type="button" data-preview-view="map" aria-pressed="true" aria-label="Show route map">Route</button>' : "") +
        model.photos.map((url, i) => `<button type="button" data-preview-view="${i}" aria-pressed="${!route && i === 0}" aria-label="Show photo ${i + 1}"><img src="${e(url)}" alt="" loading="lazy" referrerpolicy="no-referrer"></button>`).join("");
    return `<article id="activity-preview" class="activity-preview" aria-label="Activity preview">
        <header class="preview-heading"><div class="preview-topline"><div class="preview-type">${e(model.type)}</div>${model.href ? `<a class="preview-strava-link" href="${model.href}" target="_blank" rel="noopener noreferrer">View on Strava &#8599;</a>` : ""}</div><h2>${e(model.title)}</h2><p>${e(model.date)}</p></header>
        <dl class="preview-stats"><div><dt>Distance</dt><dd>${model.distance} <small>mi</small></dd></div><div><dt>${model.timeLabel}</dt><dd>${model.duration}</dd></div><div><dt>Avg. pace</dt><dd>${model.pace} <small>/mi</small></dd></div></dl>
        ${media ? `<div class="preview-media"><div class="preview-map" data-preview-map ${route ? "" : "hidden"}></div><img class="preview-photo" data-preview-photo alt="Activity photo" referrerpolicy="no-referrer" ${route ? "hidden" : `src="${e(model.photos[0])}"`}><p class="preview-media-error" data-preview-error role="status" hidden></p></div><div class="preview-gallery" aria-label="Route and photos">${buttons}<span data-preview-caption></span></div>` : '<p class="preview-empty">No saved route or photos for this activity.</p>'}
        <div class="preview-context">${model.elevation ? `<span>${model.elevation}</span>` : ""}${weather && !weather.error ? `<span>${weather.temperature.toFixed(0)}&#176;F &middot; Feels like ${weather.apparentTemperature.toFixed(0)}&#176;F &middot; ${(weather.humidity * 100).toFixed(0)}% humidity</span>` : ""}</div>
    </article>`;
}

function mountActivityPreview(element, activity, leaflet = globalThis.L) {
    const model = activityPreviewModel(activity);
    const mapElement = element.querySelector("[data-preview-map]");
    const image = element.querySelector("[data-preview-photo]");
    const error = element.querySelector("[data-preview-error]");
    const caption = element.querySelector("[data-preview-caption]");
    let map = null;
    let selectedView = model.route.length ? "map" : "0";
    if (!mapElement) return () => {};
    function fallbackRoute() {
        // Keep the saved route visible even if the map library cannot load.
        const step = Math.max(1, Math.ceil(model.route.length / 3000));
        const points = model.route.filter((_, i) => i % step === 0 || i === model.route.length - 1).map(([lat, lon]) => [lon * Math.cos(model.route[0][0] * Math.PI / 180), -lat]);
        const xs = points.map(p => p[0]), ys = points.map(p => p[1]);
        const minX = Math.min(...xs), minY = Math.min(...ys);
        const scale = Math.min(350 / (Math.max(...xs) - minX || 1), 235 / (Math.max(...ys) - minY || 1));
        const path = points.map(([x, y]) => `${(20 + (x - minX) * scale).toFixed(1)},${(20 + (y - minY) * scale).toFixed(1)}`).join(" ");
        mapElement.innerHTML = `<svg viewBox="0 0 390 275" role="img" aria-label="Saved activity route"><polyline points="${path}" fill="none" stroke="#fc5200" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/></svg><span class="preview-map-note">Saved route &middot; background map unavailable</span>`;
    }
    if (model.route.length) {
        if (leaflet) {
            try {
                map = leaflet.map(mapElement, { scrollWheelZoom: false });
                const tiles = leaflet.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}", {
                    maxZoom: 19,
                    attribution: 'Tiles &copy; Esri &mdash; Esri, HERE, Garmin, USGS, NGA, EPA, NPS',
                }).addTo(map);
                tiles.on("tileerror", () => {
                    if (selectedView !== "map") return;
                    error.textContent = "Background map could not load. The saved route is still shown.";
                    error.hidden = false;
                });
                const line = leaflet.polyline(model.route, { color: "#fc5200", weight: 4, opacity: 1 }).addTo(map);
                leaflet.circleMarker(model.route[0], { radius: 5, color: "#fff", weight: 2, fillColor: "#fc5200", fillOpacity: 1 }).addTo(map);
                map.fitBounds(line.getBounds(), { padding: [20, 20], maxZoom: 16 });
            } catch (_) { map?.remove(); map = null; fallbackRoute(); }
        } else fallbackRoute();
    }
    image.addEventListener("error", () => {
        if (selectedView === "map") return;
        image.hidden = true;
        error.textContent = "This saved photo could not load. You can view it on Strava.";
        error.hidden = false;
    });
    function select(view) {
        selectedView = view;
        const isMap = view === "map";
        mapElement.hidden = !isMap;
        image.hidden = isMap;
        error.hidden = true;
        if (!isMap) image.src = model.photos[Number(view)];
        else map?.invalidateSize();
        caption.textContent = isMap ? `Route${model.photos.length ? ` + ${model.photos.length} photo${model.photos.length > 1 ? "s" : ""}` : ""}` : `Photo ${Number(view) + 1} of ${model.photos.length}`;
        element.querySelectorAll("[data-preview-view]").forEach(button => button.setAttribute("aria-pressed", String(button.dataset.previewView === view)));
    }
    element.querySelectorAll("[data-preview-view]").forEach(button => button.addEventListener("click", () => select(button.dataset.previewView)));
    select(model.route.length ? "map" : "0");
    return () => { map?.remove(); };
}

if (typeof module !== "undefined") module.exports = { previewEscape, decodeActivityRoute, activityPhotoUrls, activityPreviewModel, activityPreviewMarkup, mountActivityPreview };
