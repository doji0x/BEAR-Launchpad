import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createWorkerRuntimeServer } from '../src/worker-runtime-http.js';
import { publicKey } from './fixtures.js';
const workerAddress = publicKey('runtime-api-worker'), sourceMint = publicKey('runtime-api-mint'), token = 'e'.repeat(64);
async function fixture(t) {
  const calls = [];
  const server = createWorkerRuntimeServer({ workerAddress, token,
    pool: { query: async (_sql, [mint]) => { calls.push('query'); return { rows: mint === sourceMint ? [{ manifest: { workerAddress } }] : [] }; } },
    scheduler: { status: async () => ({ executionEnabled: false }), wake: () => ({ status: 'accepted' }) },
    cash: { open: async input => { calls.push(input); return { status: 'opened' }; } },
    credits: { recordOperatingSeed: async input => { calls.push(input); return { status: 'bound' }; } },
  });
  const { port } = await server.listen(); t.after(() => server.close());
  const url = `http://127.0.0.1:${port}`;
  return { calls, url, request: (path, body, authorized = true) => fetch(`${url}${path}`, { method: 'POST',
    headers: { 'content-type': 'application/json', ...(authorized ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) }) };
}
test('operator endpoints require authentication; public liveness reveals no wallet or configuration', async t => {
  const f = await fixture(t);
  assert.deepEqual(await (await fetch(`${f.url}/healthz`)).json(), { status: 'ok' });
  assert.equal((await fetch(`${f.url}/v1/status`)).status, 401);
  for (const path of ['/v1/wake', '/v1/bootstrap', '/v1/seed']) assert.equal((await f.request(path, {}, false)).status, 401);
  assert.deepEqual(f.calls, []);
  const status = await fetch(`${f.url}/v1/status`, { headers: { authorization: `Bearer ${token}` } });
  assert.deepEqual(await status.json(), { executionEnabled: false });
});
test('bootstrap is scoped to configured worker and only accepts a verified source mint', async t => {
  const f = await fixture(t);
  assert.equal((await f.request('/v1/bootstrap', { sourceMint: publicKey('other-worker-source') })).status, 400);
  assert.equal((await f.request('/v1/bootstrap', { sourceMint, amount: '1000' })).status, 400);
  assert.equal((await f.request('/v1/bootstrap', { sourceMint })).status, 200);
  assert.equal(f.calls.filter(c => typeof c === 'object').length, 1); assert.equal(f.calls.at(-1).sourceMint, sourceMint);
});
test('seed endpoint cannot invent amounts or override worker; wake cannot change execution mode', async t => {
  const f = await fixture(t), body = { signature: '1'.repeat(64), requestId: crypto.randomUUID() };
  for (const extra of [{ amount: '999' }, { workerAddress: publicKey('other') }]) assert.equal((await f.request('/v1/seed', { ...body, ...extra })).status, 400);
  assert.deepEqual(f.calls, []); assert.equal((await f.request('/v1/seed', body)).status, 200);
  assert.equal(f.calls[0].workerAddress, workerAddress); assert.equal(f.calls[0].signature, body.signature);
  assert.equal((await f.request('/v1/wake', { executionEnabled: true })).status, 400);
  assert.deepEqual(await (await f.request('/v1/wake', {})).json(), { status: 'accepted' });
});
test('runtime executable refuses missing configuration and prints bounded diagnostics', async () => {
  await assert.rejects(promisify(execFile)(process.execPath, [new URL('../scripts/start-runtime.js', import.meta.url).pathname], {
    env: { ...process.env, WORKER_WALLET: 'fixture-private-value-never-print' },
  }), error => {
    assert.equal(error.code, 1); assert.match(error.stdout, /RUNTIME_CONFIG_REQUIRED/);
    assert.equal(`${error.stdout}${error.stderr}`.includes('fixture-private-value-never-print'), false); return true;
  });
});
