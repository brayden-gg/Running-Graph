const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { scoringDetailsMarkup } = require('../public/statePoints');
const { activityPreviewMarkup, previewEscape } = require('../public/activityPreview');

test('saving a scoring correction updates the selected card and chart without starting a sync', async () => {
    const nodes = {}, calls = [];
    let markup = '', reloads = 0;
    const widget = {};
    Object.defineProperty(widget, 'innerHTML', { get: () => markup, set: value => {
        markup = value;
        nodes['weather-status'] = {};
        nodes['scoring-location-save'] = {};
        nodes['scoring-location-select'] = { value: 'US-MA' };
        nodes['scoring-location-status'] = {};
    } });
    nodes.widget = widget;
    const weather = { error: 'No weather' };
    const options = [{ place_id: 'US-MA', kind: 'state', name: 'Massachusetts' }];
    const initial = { id: 11, name: 'Manual run', type: 'Run', distance: 3218.688, elapsed_time: 900, weather,
        state_country_points_info: { year: 2026, points: 0, partial: true } };
    const updated = { ...initial, scoring_location: { status: 'assigned', source: 'manual', place: options[0] }, state_country_points_info: { year: 2026, points: 1, locationPoints: 1, partial: false } };
    const context = vm.createContext({ document: { getElementById: id => nodes[id] },
        activityPreviewMarkup, previewEscape, scoringDetailsMarkup, mountActivityPreview: () => () => {},
        loadSavedData: async () => { reloads++; return { strava: [updated], geographyOptions: options }; },
        fetch: async (url, request) => { calls.push([url, request]); return { ok: true, json: async () => ({ activity_id: 11, place_id: 'US-MA' }) }; },
    });
    const source = fs.readFileSync(require.resolve('../public/script.js'), 'utf8');
    vm.runInContext(source.slice(source.indexOf('async function showActivityDetails('), source.indexOf('function calcPace(')), context);
    context.initial = initial; context.weather = weather; context.options = options;
    await vm.runInContext('showActivityDetails(initial, weather, options)', context);
    await nodes['scoring-location-save'].onclick();
    assert.equal(calls.length, 1);
    assert.equal(calls[0][0], '/activity-location/11');
    assert.equal(calls[0][1].method, 'POST');
    assert.deepEqual(JSON.parse(calls[0][1].body), { place_id: 'US-MA' });
    assert.equal(reloads, 1);
    assert(markup.includes('value="US-MA" selected'));
    assert(!markup.includes('points so far'));
    assert.match(nodes['scoring-location-status'].textContent, /recalculated/);
});
