const test = require('node:test');
const assert = require('node:assert/strict');
const { mileagePoints, scoringYear, calculateStatePoints, scoringDetailsMarkup, statePointsTooltip, locationMileageTooltip } = require('../public/statePoints');
const { prepareActivityData } = require('../public/activityData');
const MILE = 1609.344;
const run = (id, miles, date = '2026-06-01T12:00:00Z', extra = {}) => ({ id, type: 'Run', distance: miles * MILE, start_date: date, start_date_local: date, ...extra });
const location = (a, place_id = 'US-MA') => ({ activity_id: a.id, status: 'assigned', start_latlng: a.start_latlng || null, source: 'boundary', place: { place_id, name: place_id, kind: place_id.startsWith('US-') ? 'state' : 'country' } });
function game(runs, places) { return calculateStatePoints(runs, Object.fromEntries(runs.map((a, i) => [a.id, location(a, places?.[i])]))); }

test('points use accumulated whole-mile digits with zero below one mile', () => {
    for (const [miles, expected] of [[0, 0], [.99999, 0], [1, 1], [9.99999, 1], [10, 2], [99.99999, 2], [100, 3], [1000, 4]]) assert.equal(mileagePoints(miles * MILE), expected);
    assert.equal(mileagePoints(Infinity), 0);
    assert.equal(mileagePoints(-1), 0);
});

test('the example produces seven points and distinct countries form one bucket each', () => {
    const runs = [run(1, 1050), run(2, 18), run(3, 5)];
    const result = game(runs, ['US-MA', 'US-NY', 'COUNTRY-CAN']);
    assert.equal(result.byActivityId[3].points, 7);
    assert.equal(result.byActivityId[3].locationPoints, 1);
    assert.equal(result.byActivityId[2].locationPoints, 2);
    assert.deepEqual(result.info.byYear[2026].places.map(p => p.points), [4, 2, 1]);
    assert.equal(game([run(1, 5), run(2, 5)], ['COUNTRY-CAN', 'COUNTRY-CAN']).byActivityId[2].points, 2);
});

test('prefix scores are ordered by time and reset on local January first', () => {
    const runs = [run(3, 1, '2026-01-01T01:00:00Z'), run(2, 9, '2025-12-31T23:00:00Z'), run(1, 1, '2025-01-01T12:00:00Z')];
    const result = game(runs);
    assert.equal(result.byActivityId[1].points, 1);
    assert.equal(result.byActivityId[2].points, 2);
    assert.equal(result.byActivityId[3].points, 1);
    assert.equal(scoringYear({ start_date: '2026-01-01T01:00:00Z', timezone: '(GMT-05:00) America/New_York' }), 2025);
    assert.equal(scoringYear({ start_date: '2026-01-01T01:00:00Z', start_date_local: '2025-12-31T20:00:00Z' }), 2025);
    assert.equal(scoringYear({ start_date: 'bad' }), undefined);
});

test('fractional runs add before scoring, without rounding individual distances', () => {
    const runs = Array.from({ length: 100 }, (_, i) => run(i + 1, .1));
    const result = game(runs);
    assert.equal(result.byActivityId[9].points, 0);
    assert.equal(result.byActivityId[10].points, 1);
    assert.equal(result.byActivityId[100].points, 2);
});

test('missing and stale locations leave an explicitly partial confirmed score', () => {
    const first = run(1, 10), second = run(2, 100, undefined, { start_latlng: [42, -71] });
    const result = calculateStatePoints([first, second], { 1: location(first), 2: { ...location(second), start_latlng: [43, -71] } });
    assert.equal(result.byActivityId[1].partial, false);
    assert.equal(result.byActivityId[2].points, 2);
    assert.equal(result.byActivityId[2].partial, true);
    assert.equal(result.info.unassigned, 1);
    assert.equal(result.locations[2].status, 'unassigned');
});

test('rides and invalid inputs cannot inflate running points', () => {
    const runs = [run(1, 5), run(2, 100, undefined, { type: 'Ride' }), run(3, -5), run(4, 5, 'bad')];
    const result = game(runs);
    assert.equal(result.byActivityId[2], undefined);
    assert.equal(result.byActivityId[3].points, 1);
    assert.equal(result.byActivityId[3].partial, true);
    assert.equal(result.byActivityId[4], undefined);
    assert.equal(result.info.invalidDates, 1);
    assert.equal(result.info.invalidDistances, 1);
});

test('preparing chart data preserves raw activities and scores before filtering', () => {
    const runs = [run(1, 9), run(2, 1)];
    const before = JSON.stringify(runs);
    const prepared = prepareActivityData({ strava: runs, geographyByActivityId: { 1: location(runs[0]), 2: location(runs[1]) } });
    assert.equal(prepared.strava.filter(a => a.id === 2)[0].state_country_points, 2);
    assert.equal(JSON.stringify(runs), before);
    assert.equal(runs[0].state_country_points, undefined);
});

test('scores use a compact tooltip while the preview keeps only correction controls', () => {
    const activity = { ...run(1, 5), scoring_location: { status: 'assigned', source: 'manual', place: { place_id: 'US-RI', name: 'Rhode Island' } },
        state_country_points_info: { points: 7, locationPoints: 2, year: 2023, partial: true } };
    assert.equal(statePointsTooltip(activity), '7, RI: 2');
    assert.equal(statePointsTooltip({ ...activity, scoring_location: { place: { place_id: 'COUNTRY-CAN', name: 'Canada' } } }), '7, Canada: 2');
    const html = scoringDetailsMarkup(activity, [{ place_id: 'US-RI', name: '<b>RI</b>', kind: 'state' }]);
    assert(!html.includes('points so far'));
    assert(!html.includes('Scoring location:'));
    assert(html.includes('&lt;b&gt;RI&lt;/b&gt;'));
    assert(html.includes('scoring-location-save'));
    assert.equal(scoringDetailsMarkup({ type: 'Ride' }), '');
});

test('current-place mileage accumulates independently, resumes on return, and resets yearly', () => {
    const runs = [run(1, 5, '2025-12-01T12:00:00Z'), run(2, 2, '2025-12-02T12:00:00Z'), run(3, 3, '2025-12-03T12:00:00Z'), run(4, 1, '2026-01-01T12:00:00Z')];
    const result = game(runs, ['US-MA', 'US-RI', 'US-MA', 'US-MA']);
    assert.deepEqual(runs.map(a => result.byActivityId[a.id].locationMiles), [5, 2, 8, 1]);
    const prepared = prepareActivityData({ strava: runs, geographyByActivityId: { 1: location(runs[0]), 2: location(runs[1], 'US-RI'), 3: location(runs[2]), 4: location(runs[3]) } });
    assert.equal(locationMileageTooltip(prepared.strava[1]), 'RI: 2.0 mi');
    assert.equal(calculateStatePoints([run(5, 10)], {}).byActivityId[5].locationMiles, undefined);
});
