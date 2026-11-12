const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const script = fs.readFileSync(require.resolve('../public/exchange_token.html'), 'utf8').match(/<script>([\s\S]*?)<\/script>/)[1];
async function callback(search, fetch) {
    const status = {}, visits = [], history = [];
    await vm.runInNewContext(script, {
        URLSearchParams, encodeURIComponent, fetch,
        document: { getElementById: () => status },
        window: { location: { search, pathname: '/exchange_token.html', replace: url => visits.push(url) },
            history: { replaceState: (...args) => history.push(args[2]) } },
    });
    return { status, visits, history };
}

test('OAuth callback exchanges a valid code and clears it from browser history', async () => {
    const calls = [];
    const result = await callback('?code=code-value', async url => {
        calls.push(url); return { ok: true, json: async () => ({ success: true }) };
    });
    assert.deepEqual(calls, ['/fixCode/code-value']);
    assert.deepEqual(result.visits, ['index.html']);
    assert.deepEqual(result.history, ['/exchange_token.html']);
});

test('cancelled OAuth never sends a missing code and connection failures remain actionable', async () => {
    for (const query of ['', '?error=access_denied']) {
        const result = await callback(query, () => assert.fail('Must not exchange an absent code'));
        assert.match(result.status.textContent, /not completed/);
        assert.equal(result.visits.length, 0);
    }
    const failed = await callback('?code=valid', async () => { throw new Error('Offline'); });
    assert.match(failed.status.textContent, /Offline/);
    assert.match(failed.status.textContent, /try again/);
    assert.equal(failed.visits.length, 0);
});
