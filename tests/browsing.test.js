const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

async function page() {
    const nodes = {}, calls = [];
    let drawings = 0, destroyed = 0;
    class Element {
        constructor() { this.children = []; this.style = {}; this.dataset = {}; this.listeners = {}; this.checked = false; }
        appendChild(child) { this.children.push(child); if (child.id) nodes[child.id] = child; }
        set innerHTML(value) { this.html = value; this.children = []; }
        get innerHTML() { return this.html || ""; }
        addEventListener(type, callback) { this.listeners[type] = callback; }
        getContext() { return {}; }
    }
    for (const id of ["graph", "form", "widget", "data-status", "sync-button", "sync-status", "last-sync", "resume-status", "import-status", "weather-job-status", "analysis-job-status"]) nodes[id] = new Element();
    let location = new URL("http://localhost:3000/");
    const window = { outerWidth: 1400, get location() { return location; },
        history: { replaceState(a, b, url) { location = new URL(url); } }, addEventListener() {} };
    class FormData {
        constructor(form) {
            const entries = [];
            const visit = node => {
                if (node.name && (node.type !== "checkbox" || node.checked)) entries.push([node.name, node.type === "checkbox" ? "on" : node.value || ""]);
                node.children.forEach(visit);
            };
            visit(form);
            return entries;
        }
    }
    const context = vm.createContext({
        window, URL, URLSearchParams, FormData, console: { log() {}, error() {} },
        document: { createElement: () => new Element(), getElementById: id => nodes[id] },
        setInterval() { throw new Error("Unexpected sync timer while browsing"); }, clearInterval() {},
        fetch: async url => {
            calls.push(url);
            if (url === "/sync-status") return { ok: true, json: async () => ({ lastSuccessfulSync: null }) };
            if (url === "/getData") return { ok: true, json: async () => ({ strava: [{
                id: 11, name: "Easy run", type: "Run", start_date: "2020-07-03T03:38:25Z", distance: 5000, moving_time: 1800,
            }] }) };
            throw new Error(`Unexpected browsing request: ${url}`);
        },
        Chart: class {
            constructor(ctx, config) { drawings++; this.config = config; this.options = config.options; this.scales = { "x-axis-1": { min: 0, max: 1 } }; }
            destroy() { destroyed++; }
        },
    });
    for (const name of ["time.js", "commonEvents.js", "units.js", "MenuElement.js", "statePoints.js", "activityData.js", "syncController.js", "activityPreview.js", "script.js"]) {
        vm.runInContext(fs.readFileSync(path.join(__dirname, "../public", name), "utf8"), context, { filename: name });
    }
    await new Promise(resolve => setImmediate(resolve));
    return { nodes, calls, context, window, drawings: () => drawings, destroyed: () => destroyed };
}

test("startup and filter changes only read local data; bookmarks update without navigation", async () => {
    const p = await page();
    assert.deepEqual(p.calls, ["/getData", "/sync-status"]);
    assert.equal(p.drawings(), 1);
    p.nodes.filterInc.value = "Easy";
    p.nodes.form.listeners.change();
    assert.equal(p.drawings(), 2);
    assert.equal(p.window.location.search.includes("filterInc=Easy"), true);
    assert.deepEqual(p.calls, ["/getData", "/sync-status"]);
    p.nodes.filterInc.value = "[";
    const previous = p.destroyed();
    p.nodes.form.listeners.change();
    assert.equal(p.destroyed(), previous);
    assert.match(p.nodes["data-status"].textContent, /Invalid filter/);
    let prevented = false;
    p.nodes.form.listeners.submit({ preventDefault() { prevented = true; } });
    assert(prevented);
});

test("axis-specific distance choices stay independent and titles do not accumulate", async () => {
    const p = await page();
    p.nodes.x.value = "equivalent_times";
    p.nodes.y.value = "equivalent_times";
    p.nodes.form.listeners.change();
    p.nodes.xDropdown.value = "1 mile";
    p.nodes.yDropdown.value = "5K";
    p.nodes.form.listeners.change();
    assert.equal(vm.runInContext('xMetric.generate({race_analysis:{equivalent_times:{"1 mile":300,"5K":1000}}})', p.context), 300);
    assert.equal(vm.runInContext('yMetric.generate({race_analysis:{equivalent_times:{"1 mile":300,"5K":1000}}})', p.context), 1000);
    assert.equal(vm.runInContext('units.equivalent_times.title', p.context), "Equiv. Race Time");
    p.nodes.activityType.value = "WeightTraining";
    p.nodes.form.listeners.change();
    assert.equal(vm.runInContext('xAxis.optionValues.includes(xAxis.value) && yAxis.optionValues.includes(yAxis.value)', p.context), true);
    assert.deepEqual(p.calls, ["/getData", "/sync-status"]);
});

test("one workflow button renders its next action and separate recovery buttons are absent", async () => {
    const p = await page();
    assert.equal(p.nodes["sync-button"].textContent, "Sync Strava");
    assert.equal(p.nodes["sync-button"].dataset.action, "sync");
    const html = fs.readFileSync(path.join(__dirname, "../public/index.html"), "utf8");
    for (const id of ["import-button", "weather-button", "analysis-button", "connect-button"]) {
        assert.equal(html.includes(`id="${id}"`), false);
        assert.equal(p.nodes[id], undefined);
    }
});

test("year-to-date state/country points are available on either axis", async () => {
    const p = await page();
    p.nodes.x.value = "year_state_country_points";
    p.nodes.y.value = "year_state_country_points";
    p.nodes.form.listeners.change();
    assert.equal(vm.runInContext('xMetric.title', p.context), "Year-to-date State/Country Points");
    assert.equal(vm.runInContext('yMetric.title', p.context), "Year-to-date State/Country Points");
    assert.match(p.nodes['data-status'].textContent, /unassigned locations|invalid dates/);
    assert.deepEqual(p.calls, ['/getData', '/sync-status']);
});
