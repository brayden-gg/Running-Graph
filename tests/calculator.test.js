const test = require("node:test");
const assert = require("node:assert/strict");
const { calculate, seconds } = require("../scripts/calculate_analysis");
const distances = ["1 mile", "3000 m", "2 miles", "5K", "8K", "10K"];
function compute(input) {
    if (input.mode === "eqperformance") return { blocks: distances.map(name => ["tableresults.tablerow", { DISTANCE_NAME: name, TIME: "20:00.0" }]) };
    if (input.mode === "climbpace") return { blocks: [["table2results", { FLATTIME: "19:45.2" }], ["table2results.hypresults", { HYPTIME: "19:55.5" }]] };
    return { blocks: [["tableresults.tablerow", { DISTANCE_NAME: "60F/16C or below", TIME: "19:30" }]] };
}
const input = { distance: 5000, elapsed_time: 1200, elevation_gain: 30, hills: 68, temperature: 80 };

test("structured calculator results normalize to seconds and omit absent-weather adjustments", () => {
    assert.equal(seconds("19:60.0"), 1200);
    assert.throws(() => seconds("NaN"));
    const result = calculate(input, compute);
    assert.equal(result.toFlat, 1185.2);
    assert.equal(result.to60, 1170);
    assert.equal(result.temperature_adjustment_status, "calculated");
    assert.equal(calculate({ ...input, temperature: null }, compute).temp_equivalent, undefined);
    assert.equal(calculate({ ...input, temperature: 0 }, compute).temperature_adjustment_status, "unsupported_zero_temperature");
});

test("missing result rows and invalid inputs fail rather than fabricate results", () => {
    assert.throws(() => calculate({ ...input, elevation_gain: null }, compute));
    assert.throws(() => calculate(input, () => ({ blocks: [] })));
    assert.throws(() => calculate({ ...input, elapsed_time: -1 }, compute));
});

test("legacy Time string rounding is passed into the calculator", () => {
    const seen = [];
    calculate({ ...input, elapsed_time: 14.5, calculator_time: "0:15" }, args => { seen.push(args); return compute(args); });
    assert.equal(seen[0].time, "0:15");
});
