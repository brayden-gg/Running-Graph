// Year-to-date game scores are calculated once from all saved runs, before chart filters.
const STATE_POINTS_MILE = 1609.344;
function mileagePoints(meters) {
    if (!Number.isFinite(meters) || meters < 0) return 0;
    let points = 0;
    // A sub-micrometer tolerance avoids losing exact thresholds to floating-point addition.
    for (let threshold = STATE_POINTS_MILE; meters >= threshold - 1e-7; threshold *= 10) points++;
    return points;
}

function scoringYear(activity) {
    if (typeof activity.start_date_local === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(activity.start_date_local) && Number.isFinite(Date.parse(activity.start_date_local))) {
        return Number(activity.start_date_local.slice(0, 4));
    }
    if (!Number.isFinite(Date.parse(activity.start_date))) return undefined;
    const zone = typeof activity.timezone === 'string' ? activity.timezone.split(' ').pop() : undefined;
    if (zone) {
        try { return Number(new Intl.DateTimeFormat('en', { timeZone: zone, year: 'numeric' }).format(new Date(activity.start_date))); } catch (_) { /* Cannot establish the local calendar year. */ }
    }
    return undefined;
}

function scoringCoordinates(activity) {
    const coords = activity.start_latlng;
    return Array.isArray(coords) && coords.length === 2 && coords.every(Number.isFinite) && Math.abs(coords[0]) <= 90 && Math.abs(coords[1]) <= 180 ? coords : null;
}

function calculateStatePoints(activities, geography) {
    const years = new Map(), byActivityId = {}, locations = {};
    const info = { unassigned: 0, invalidDates: 0, invalidDistances: 0, byYear: {} };
    const runs = activities.filter(a => a.type === 'Run').slice().sort((a, b) => Date.parse(a.start_date) - Date.parse(b.start_date) || a.id - b.id);
    for (const activity of runs) {
        const raw = geography[String(activity.id)];
        const valid = raw?.activity_id === activity.id && JSON.stringify(raw.start_latlng) === JSON.stringify(scoringCoordinates(activity));
        const location = valid ? raw : { activity_id: activity.id, status: 'unassigned', place: null, reason: 'Starting location is missing or changed', source: 'boundary' };
        locations[String(activity.id)] = location;
        const year = scoringYear(activity);
        if (year === undefined || !Number.isFinite(Date.parse(activity.start_date))) { info.invalidDates++; continue; }
        if (!years.has(year)) years.set(year, { points: 0, unassigned: 0, invalidDistances: 0, places: new Map() });
        const current = years.get(year);
        if (!Number.isFinite(activity.distance) || activity.distance < 0) { current.invalidDistances++; info.invalidDistances++; }
        else if (activity.distance > 0) {
            if (location.status === 'assigned' && location.place?.place_id) {
                const key = location.place.place_id;
                if (!current.places.has(key)) current.places.set(key, { place: location.place, meters: 0, correction: 0 });
                const bucket = current.places.get(key), previous = mileagePoints(bucket.meters);
                // Compensated addition retains fractional miles across many runs.
                const adjusted = activity.distance - bucket.correction;
                const next = bucket.meters + adjusted;
                bucket.correction = (next - bucket.meters) - adjusted;
                bucket.meters = next;
                current.points += mileagePoints(bucket.meters) - previous;
            } else { current.unassigned++; info.unassigned++; }
        }
        const bucket = location.status === 'assigned' ? current.places.get(location.place?.place_id) : null;
        const locationPoints = location.status === 'assigned' ? mileagePoints(bucket?.meters || 0) : undefined;
        const locationMiles = location.status === 'assigned' && Number.isFinite(activity.distance) && activity.distance >= 0 ? (bucket?.meters || 0) / STATE_POINTS_MILE : undefined;
        byActivityId[String(activity.id)] = { points: current.points, locationPoints, locationMiles, year, partial: current.unassigned > 0 || current.invalidDistances > 0, unassigned: current.unassigned };
    }
    for (const [year, current] of years) info.byYear[year] = {
        points: current.points, unassigned: current.unassigned, invalidDistances: current.invalidDistances,
        places: [...current.places.values()].map(bucket => ({ ...bucket.place, miles: bucket.meters / STATE_POINTS_MILE, points: mileagePoints(bucket.meters) })),
    };
    return { byActivityId, locations, info };
}
if (typeof module !== 'undefined') module.exports = { mileagePoints, scoringYear, calculateStatePoints };

function scoringDetailsMarkup(activity, options = []) {
    if (activity.type !== 'Run') return '';
    const escape = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const location = activity.scoring_location;
    const groups = ['state', 'country'].map(kind => `<optgroup label="${kind === 'state' ? 'US states' : 'Countries'}">${options.filter(p => p.kind === kind).map(p => `<option value="${escape(p.place_id)}"${location?.source === 'manual' && location.place?.place_id === p.place_id ? ' selected' : ''}>${escape(p.name)}</option>`).join('')}</optgroup>`).join('');
    return `<section class="scoring-details" aria-label="Scoring location correction">${options.length ? `<details><summary>Correct scoring location</summary><label for="scoring-location-select">Count this run in</label><select id="scoring-location-select"><option value="">Use starting point automatically</option>${groups}</select><button type="button" id="scoring-location-save">Save location</button><p id="scoring-location-status" role="status"></p></details>` : ''}</section>`;
}
if (typeof module !== 'undefined') module.exports.scoringDetailsMarkup = scoringDetailsMarkup;

function statePointsTooltip(activity) {
    const score = activity.state_country_points_info;
    if (!Number.isFinite(score?.points)) return '';
    const place = activity.scoring_location?.place;
    const location = place?.place_id?.startsWith('US-') ? place.place_id.slice(3) : place?.name || 'unassigned';
    return `${score.points}, ${location}: ${Number.isFinite(score.locationPoints) ? score.locationPoints : '—'}`;
}
if (typeof module !== 'undefined') module.exports.statePointsTooltip = statePointsTooltip;

function locationMileageTooltip(activity) {
    const miles = activity.state_country_points_info?.locationMiles;
    if (!Number.isFinite(miles)) return '';
    const place = activity.scoring_location?.place;
    const label = place?.place_id?.startsWith('US-') ? place.place_id.slice(3) : place?.name || 'unassigned';
    return `${label}: ${miles.toFixed(1)} mi`;
}
if (typeof module !== 'undefined') module.exports.locationMileageTooltip = locationMileageTooltip;
