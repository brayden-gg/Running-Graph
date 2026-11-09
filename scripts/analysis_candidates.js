// Run the existing prediction functions without executing the browser app.
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const crypto = require("crypto");
const root = path.resolve(__dirname, "..");
const paths = ["public/time.js", "public/commonEvents.js", "public/script.js"];
const sources = paths.map(name => fs.readFileSync(path.join(root, name), "utf8"));
const start = sources[2].indexOf("function predictDistance(run)");
const end = sources[2].indexOf("function setEquivalentTimes(", start);
if (start < 0 || end <= start) throw new Error("Prediction functions moved; review the migration matcher before proceeding.");
const predictionSource = sources[2].slice(start, end);
const context = vm.createContext({});
vm.runInContext(sources[0] + "\n" + sources[1] + "\n" + predictionSource + `
    this.predict = activity => ({
        id: activity.id,
        name: activity.name,
        distance: predictDistance(activity),
        elapsed_time: predictTime(activity),
        calculator_time: String(predictTime(activity))
    });
`, context);
const activities = JSON.parse(fs.readFileSync(0, "utf8"));
const hash = text => crypto.createHash("sha256").update(text).digest("hex");
process.stdout.write(JSON.stringify({
    source_hashes: Object.fromEntries(paths.map((name, i) => [name, hash(sources[i])])),
    matcher_sha256: hash(sources[0] + "\n" + sources[1] + "\n" + predictionSource),
    predictions: activities.map(activity => context.predict(activity)),
}));
