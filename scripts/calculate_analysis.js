// Execute a hash-pinned calculator source locally; never fetch remote code here.
const fs = require("fs");
const vm = require("vm");
const crypto = require("crypto");
const HASH = "15bc883b5b212cb68ed0aebd5276c8f967b23cd9fc3de65a2143945bc849b6d0";
const DISTANCES = ["1 mile", "3000 m", "2 miles", "5K", "8K", "10K"];

function seconds(value) {
    if (typeof value !== "string" || !/^\d+(?::\d+){1,2}(?:\.\d+)?$/.test(value)) throw new Error("Invalid calculator time");
    const result = value.split(":").reduce((total, part) => total * 60 + Number(part), 0);
    if (!Number.isFinite(result) || result <= 0) throw new Error("Nonpositive calculator time");
    return result;
}

function calculate(input, compute) {
    for (const key of ["distance", "elapsed_time"]) {
        if (!Number.isFinite(input[key]) || input[key] <= 0) throw new Error(`Invalid ${key}`);
    }
    if (!Number.isFinite(input.elevation_gain) || input.elevation_gain < 0) throw new Error("Invalid elevation gain");
    if (!Number.isFinite(input.hills) || input.hills < 0 || input.hills > 100000) throw new Error("Invalid hypothetical climbing");
    // Preserve legacy Time.toString rounding when the prediction came from text.
    const elapsed = input.calculator_time === undefined ? input.elapsed_time : seconds(`0:${input.calculator_time}`);
    const base = { distance: input.distance / 1609.34, distance_units: 0, time: `0:${elapsed}` };
    function equivalents(time) {
        const result = compute({ ...base, time: `0:${time}`, mode: "eqperformance" });
        return Object.fromEntries(DISTANCES.map(name => {
            const rows = result.blocks.filter(([type, row]) => type === "tableresults.tablerow" && row.DISTANCE_NAME === name);
            if (rows.length !== 1) throw new Error(`Missing or duplicated calculator distance: ${name}`);
            return [name, seconds(rows[0][1].TIME)];
        }));
    }
    const climb = input.elevation_gain * 3.28083989501;
    const hills = compute({ ...base, mode: "climbpace", climbing: climb, downhill: climb,
        hypclimbing: input.hills, hypdownhill: input.hills, climbing_units: 0, downhill_units: 0 });
    const flat = hills.blocks.find(([type]) => type === "table2results");
    if (!flat) throw new Error("Missing flat-course calculation");
    const toFlat = seconds(flat[1].FLATTIME);
    const hilly = hills.blocks.find(([type]) => type === "table2results.hypresults");
    const toHilly = input.hills === 0 ? toFlat : seconds(hilly?.[1].HYPTIME);
    const output = { equivalent_times: equivalents(elapsed), toFlat, toHilly,
        flat_equivalent: equivalents(toFlat), hills_equivalent: equivalents(toHilly), hypothetical_climb_feet: input.hills };
    if (input.temperature !== null && input.temperature !== undefined) {
        if (!Number.isFinite(input.temperature)) throw new Error("Invalid apparent temperature");
        // The legacy calculator rejects exactly 0°F; never pretend an adjustment exists.
        if (input.temperature === 0) {
            output.temperature_adjustment_status = "unsupported_zero_temperature";
        } else {
            function to60(time) {
                const result = compute({ ...base, time: `0:${time}`, mode: "to60", temp1: input.temperature, temp1_units: 0 });
                const rows = result.blocks.filter(([type, row]) => type === "tableresults.tablerow" && row.DISTANCE_NAME.startsWith("60F/"));
                if (rows.length !== 1) throw new Error("Missing 60°F calculation");
                return seconds(rows[0][1].TIME);
            }
            output.to60 = to60(elapsed);
            output.toFlat_and_to60 = to60(toFlat);
            output.temp_equivalent = equivalents(output.to60);
            output.flat_temp_equivalent = equivalents(output.toFlat_and_to60);
            output.temperature_adjustment_status = "calculated";
        }
    } else output.temperature_adjustment_status = "weather_unavailable";
    return output;
}

if (require.main === module) {
    const raw = fs.readFileSync(process.argv[2]);
    if (crypto.createHash("sha256").update(raw).digest("hex") !== HASH) throw new Error("Calculator source hash mismatch");
    const context = vm.createContext({ module: { exports: {} } }, { codeGeneration: { strings: false, wasm: false } });
    vm.runInContext(raw.toString("utf8"), context, { timeout: 1000 });
    const compute = parameters => {
        // Pass serialized values, not host objects, into the provider's context.
        return JSON.parse(vm.runInContext(`JSON.stringify(module.exports.compute(${JSON.stringify(parameters)}))`, context, { timeout: 1000 }));
    };
    process.stdout.write(JSON.stringify(calculate(JSON.parse(fs.readFileSync(0, "utf8")), compute)));
}
module.exports = { calculate, seconds };
