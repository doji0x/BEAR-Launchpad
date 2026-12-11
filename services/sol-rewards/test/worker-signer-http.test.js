import test from 'node:test';
import assert from 'node:assert/strict';
import { createPrivateServer, privateUrl } from '../src/private-http.js';
import { createWorkerSignerServer, createWorkerSignerClient } from '../src/worker-signer-http.js';
import { RewardError } from '../../../base44/shared/solRewards/primitives.js';
const token = 'a'.repeat(64), workerAddress = '11111111111111111111111111111111', attemptId = crypto.randomUUID();
const signed = { attemptId, signature: '1'.repeat(64), messageHash: 'b'.repeat(64), transactionHash: 'c'.repeat(64) };
async function fixture(t, overrides = {}) {
  const calls = [], logs = [];
  const server = createWorkerSignerServer({ token, workerAddress, log: event => logs.push(event),
    pool: { query: async () => { calls.push('query'); return { rows: [{ worker_address: workerAddress }] }; } },
    signer: { signApproved: async () => { calls.push('sign'); return signed; }, recoverSigned: async () => { calls.push('recover'); return signed; } }, ...overrides });
  const { port } = await server.listen(); t.after(() => server.close());
  const url = `http://127.0.0.1:${port}`;
  return { server, calls, logs, url, client: createWorkerSignerClient({ url, token }), request: (path, body, headers = {}) => fetch(`${url}${path}`, {
    method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body),
  }) };
}
test('private signing authenticates before parsing JSON or touching database/custody', async t => {
  const f = await fixture(t);
  for (const authorization of ['', `Bearer ${'b'.repeat(64)}`, 'Bearer secret-parser-injection']) {
    const response = await f.request('/v1/sign', '{malformed', { authorization });
    assert.equal(response.status, 401); assert.equal((await response.json()).code, 'PRIVATE_UNAUTHORIZED');
  }
  assert.deepEqual(f.calls, []);
  assert.equal(JSON.stringify(f.logs).includes('secret-parser'), false);
});
test('private signing rejects browser origins, extra fields, invalid IDs and oversized bodies', async t => {
  const f = await fixture(t);
  assert.equal((await f.request('/v1/sign', { attemptId }, { origin: 'https://browser.example' })).status, 401);
  for (const body of [{ attemptId, transaction: 'raw' }, { attemptId: 'bad' }, 'x'.repeat(2049)]) assert.equal((await f.request('/v1/sign', body)).status, 400);
  assert.deepEqual(f.calls, []);
});
test('private signer rejects cross-wallet attempts, including prior-result recovery', async t => {
  const f = await fixture(t, { pool: { query: async () => ({ rows: [{ worker_address: 'different' }] }) } });
  for (const path of ['/v1/sign', '/v1/recover']) assert.equal((await f.request(path, { attemptId })).status, 400);
  assert.deepEqual(f.calls, []);
});
test('sign/recover return only bounded identities; recovery works when signing disabled', async t => {
  const f = await fixture(t, { signer: { signApproved: async () => { throw new RewardError('WORKER_SIGNING_DISABLED'); }, recoverSigned: async () => signed } });
  await assert.rejects(f.client.signApproved({ attemptId }), /PRIVATE_SIGNER_UNAVAILABLE/);
  assert.deepEqual(await f.client.recoverSigned({ attemptId }), signed);
  const response = await f.request('/v1/sign', { attemptId });
  assert.equal(response.headers.get('cache-control'), 'no-store'); assert.equal(response.headers.has('access-control-allow-origin'), false);
  assert.equal((await response.json()).code, 'WORKER_SIGNING_DISABLED');
});
test('private HTTP strips raw provider failures from response and logs', async t => {
  const f = await fixture(t, { signer: { signApproved: async () => { throw new Error(`postgres://secret ${token}`); } } });
  const response = await f.request('/v1/sign', { attemptId });
  const output = JSON.stringify([await response.json(), f.logs]);
  assert.equal(output.includes(token), false); assert.equal(output.includes('postgres://'), false);
  assert.match(output, /UNEXPECTED_VERIFICATION_FAILURE/);
});
test('private client disallows credential-bearing, non-TLS remote or redirect URLs', async t => {
  for (const url of ['http://remote.example', 'https://user:secret@private.example', 'https://private.example?secret=x', 'https://private.example/v1', 'https://private.example#x']) assert.throws(() => privateUrl(url), /PRIVATE_URL_REQUIRED/);
  const f = await fixture(t);
  const client = createWorkerSignerClient({ url: f.url, token, fetchImpl: async (_url, options) => { assert.equal(options.redirect, 'error'); return new Response('', { status: 302, headers: { location: 'https://external.example' } }); } });
  await assert.rejects(client.signApproved({ attemptId }), /PRIVATE_SIGNER_UNAVAILABLE/);
});
test('private client rejects invalid identities, extra data, excessive bodies and upstream errors', async () => {
  for (const body of [{ ...signed, attemptId: crypto.randomUUID() }, { ...signed, secret: 'extra' }, { ...signed, signature: 'bad' }, 'x'.repeat(4097), 'provider secret']) {
    const client = createWorkerSignerClient({ url: 'https://private.example', token, fetchImpl: async () => new Response(typeof body === 'string' ? body : JSON.stringify(body), { headers: { 'content-type': 'application/json' } }) });
    await assert.rejects(client.signApproved({ attemptId }), /PRIVATE_SIGNER_UNAVAILABLE/);
  }
});
test('private client timeout preserves attempt identity for later recovery', async t => {
  let release; const blocked = new Promise(resolve => { release = resolve; });
  const f = await fixture(t, { signer: { signApproved: async input => { assert.equal(input.attemptId, attemptId); await blocked; return signed; }, recoverSigned: async () => signed } });
  const client = createWorkerSignerClient({ url: f.url, token, timeoutMs: 100 });
  try { await assert.rejects(client.signApproved({ attemptId }), /PRIVATE_SIGNER_UNAVAILABLE/); }
  finally { release(); }
  assert.deepEqual(await client.recoverSigned({ attemptId }), signed);
});
test('private server limits concurrent admitted work and binds only loopback', async t => {
  let release, entered; const blocked = new Promise(resolve => { release = resolve; }), admitted = new Promise(resolve => { entered = resolve; });
  const server = createPrivateServer({ token, maxConcurrent: 1, routes: { 'POST /v1/test': { action: 'test', handle: async () => { entered(); await blocked; return {}; } } } });
  await assert.rejects(server.listen({ host: '0.0.0.0' }), /PRIVATE_BIND_INVALID/);
  const { port } = await server.listen(); t.after(() => server.close());
  const request = () => fetch(`http://127.0.0.1:${port}/v1/test`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: '{}' });
  const first = request();
  await admitted;
  try { assert.equal((await request()).status, 503); } finally { release(); await first; }
});
test('shutdown waits for signing even after the requesting socket disconnected', async () => {
  let release, entered; const blocked = new Promise(resolve => { release = resolve; }), admitted = new Promise(resolve => { entered = resolve; });
  const server = createPrivateServer({ token, routes: { 'POST /v1/test': { action: 'test', handle: async () => { entered(); await blocked; return {}; } } } });
  const { port } = await server.listen(), controller = new AbortController();
  const request = fetch(`http://127.0.0.1:${port}/v1/test`, { method: 'POST', signal: controller.signal,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: '{}' }).catch(() => {});
  await admitted; controller.abort(); await request;
  let closed = false; const closing = server.close().then(() => { closed = true; });
  await new Promise(resolve => setImmediate(resolve)); assert.equal(closed, false);
  release(); await closing; assert.equal(closed, true);
});
