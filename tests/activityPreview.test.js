const test = require('node:test');
const assert = require('node:assert/strict');
const { decodeActivityRoute, activityPhotoUrls, activityPreviewModel, activityPreviewMarkup, mountActivityPreview } = require('../public/activityPreview');
const encoded = '_p~iF~ps|U_ulLnnqC_mqNvxq`@';
const activity = { id: 11, name: 'Morning miles', type: 'Run', start_date_local: '2026-11-08T07:12:00Z', distance: 8046.72,
    moving_time: 2190, total_elevation_gain: 34, map: { summary_polyline: encoded },
    photos: { primary: { urls: { '100': 'https://example.com/small.jpg', '600': 'https://example.com/photo.jpg' }, media_type: 1 }, count: 3 } };

test('saved polylines decode to geographic coordinates; corrupt and absent routes stay absent', () => {
    assert.deepEqual(decodeActivityRoute(encoded), [[38.5, -120.2], [40.7, -120.95], [43.252, -126.453]]);
    for (const value of ['', null, 'x', '\u0000', '~~~~~~~', '?']) assert.deepEqual(decodeActivityRoute(value), []);
    assert.equal(activityPreviewModel({ ...activity, map: { summary_polyline: 'bad', polyline: encoded } }).route.length, 3);
});

test('preview uses saved primary photo once, selects full size and refuses unsafe URLs', () => {
    assert.deepEqual(activityPhotoUrls(activity), ['https://example.com/photo.jpg']);
    assert.deepEqual(activityPhotoUrls({ photos: [{ urls: { 600: 'javascript:alert(1)' } }, { urls: { 600: 'http://example.com/insecure' } }] }), []);
    assert.deepEqual(activityPhotoUrls({ photos: [{ urls: { 600: 'https://example.com/p.jpg' } }, { urls: { 600: 'https://example.com/p.jpg' } }] }), ['https://example.com/p.jpg']);
});

test('stats and title are local and markup is escaped, with an activity-specific Strava link', () => {
    const model = activityPreviewModel(activity);
    assert.equal(model.distance, '5.00');
    assert.equal(model.duration, '36:30');
    assert.equal(model.pace, '7:18');
    const html = activityPreviewMarkup({ ...activity, name: '<img src=x onerror=alert(1)>' });
    assert(html.includes('&lt;img'));
    assert(!html.includes('<iframe'));
    assert(html.includes('https://www.strava.com/activities/11'));
    assert(html.includes('data-preview-view="map"'));
    assert(html.includes('data-preview-view="0"'));
    assert(!html.includes('data-preview-view="1"'));
});

test('manual activities with no route or photos retain usable stats without invented media', () => {
    const html = activityPreviewMarkup({ id: 22, name: 'Manual race', distance: 0, elapsed_time: 65 });
    assert(html.includes('No saved route or photos'));
    assert(!html.includes('data-preview-map'));
    assert(!html.includes('data-preview-view'));
    assert(html.includes('1:05'));
    assert(!html.includes('NaN'));
});

function fixture() {
    const node = () => ({ hidden: false, textContent: '', innerHTML: '', events: {}, addEventListener(event, callback) { this.events[event] = callback; } });
    const nodes = { '[data-preview-map]': node(), '[data-preview-photo]': node(), '[data-preview-error]': node(), '[data-preview-caption]': node() };
    const buttons = ['map', '0'].map(view => ({ ...node(), dataset: { previewView: view }, setAttribute(name, value) { this[name] = value; } }));
    const element = { querySelector: selector => nodes[selector], querySelectorAll: () => buttons };
    return { nodes, buttons, element };
}

test('map-photo switching works without Leaflet and late photo errors cannot replace the map', () => {
    const { nodes, buttons, element } = fixture();
    const cleanup = mountActivityPreview(element, activity, null);
    assert(nodes['[data-preview-map]'].innerHTML.includes('<polyline'));
    assert.equal(nodes['[data-preview-map]'].hidden, false);
    buttons[1].events.click();
    assert.equal(nodes['[data-preview-map]'].hidden, true);
    assert.equal(nodes['[data-preview-photo]'].src, 'https://example.com/photo.jpg');
    assert.equal(buttons[1]['aria-pressed'], 'true');
    nodes['[data-preview-photo]'].events.error();
    assert.equal(nodes['[data-preview-error]'].hidden, false);
    buttons[0].events.click();
    nodes['[data-preview-photo]'].events.error();
    assert.equal(nodes['[data-preview-error]'].hidden, true);
    assert.equal(nodes['[data-preview-map]'].hidden, false);
    cleanup();
});

test('live map fits saved coordinates, keeps tile errors separate, and releases resources', () => {
    const { nodes, buttons, element } = fixture();
    let removed = 0, invalidated = 0, points, tileError, fit;
    const map = { remove() { removed++; }, invalidateSize() { invalidated++; }, fitBounds(bounds, options) { fit = { bounds, options }; } };
    const leaflet = {
        map: () => map,
        tileLayer: (url, options) => { assert(url.includes('{z}/{y}/{x}')); assert(options.attribution.includes('Esri')); return { addTo: () => ({ on(event, handler) { tileError = handler; } }) }; },
        polyline: route => { points = route; return { addTo: () => ({ getBounds: () => 'saved bounds' }) }; },
        circleMarker: () => ({ addTo() {} }),
    };
    const cleanup = mountActivityPreview(element, activity, leaflet);
    assert.equal(points.length, 3);
    assert.equal(fit.bounds, 'saved bounds');
    assert.equal(fit.options.maxZoom, 16);
    buttons[1].events.click(); tileError();
    assert.equal(nodes['[data-preview-error]'].hidden, true);
    buttons[0].events.click(); tileError();
    assert.equal(nodes['[data-preview-error]'].hidden, false);
    assert(invalidated > 0);
    cleanup();
    assert.equal(removed, 1);
});
