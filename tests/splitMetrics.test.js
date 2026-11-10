const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const context = vm.createContext({ calcPace: (meters, seconds) => seconds / (meters / 1609.34) });
vm.runInContext(fs.readFileSync(require.resolve('../public/time.js'), 'utf8') + '\n' +
    fs.readFileSync(require.resolve('../public/units.js'), 'utf8') + '\nthis.metrics = units;', context);
const race = context.metrics.race_split_times.generate;
const workout = context.metrics.workout_split_times.generate;

test('absent and non-text descriptions/notes do not crash split metrics', () => {
    for (const fields of [{}, { description: null, private_note: null }, { description: 42, private_note: {} }]) {
        assert.equal(race({ workout_type: 1, ...fields }), undefined);
        assert.equal(workout({ workout_type: 3, name: '400 repeats', ...fields }), undefined);
    }
});

test('race times in description and private note stay separate and preserve fractions', () => {
    assert.deepEqual(Array.from(race({ workout_type: 1, description: '5:10', private_note: '10:21.5' })), [310, 621.5]);
    assert.deepEqual(Array.from(race({ workout_type: 1, description: '5:10 10:21.5' })), [310, 621.5]);
});

test('race fallback accumulates saved laps without requiring a split field', () => {
    const laps = [300, 310, 320].map(elapsed_time => ({ distance: 1609.34, elapsed_time }));
    assert.deepEqual(Array.from(race({ workout_type: 1, laps })), [300, 610, 930]);
    assert.deepEqual(Array.from(race({ workout_type: 1, splits_standard: laps.map((lap, i) => ({ ...lap, split: i + 1 })) })), [300, 610, 930]);
});

test('workout parsing handles a missing note or title and retains short repetition times', () => {
    assert.deepEqual(Array.from(workout({ workout_type: 3, description: '2:10 2:12' })), [130, 132]);
    assert.deepEqual(Array.from(workout({ workout_type: 3, name: '400 repeats', private_note: '65.5 66.2' })), [65.5, 66.2]);
    assert.equal(race({ workout_type: 0, description: '5:10 10:20' }), undefined);
});
