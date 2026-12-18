import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { memoryEntities } from './hosted-fixtures.js';
const entry = new URL('../../../base44/functions/solRewardsWorker/entry.ts', import.meta.url).href;
const mock = new URL('./hosted-entry-mocks.js', import.meta.url).href;
registerHooks({ resolve(specifier, context, next) {
  if (context.parentURL === entry && (specifier.startsWith('npm:') || specifier === 'base44:runtime' || specifier.includes('hostedRuntime'))) return { url: mock, shortCircuit: true };
  return next(specifier, context);
} });
const { default: handle } = await import(entry);
const request = body => new Request('https://example.invalid/rewards', { method: 'POST', body: JSON.stringify(body) });
test('all reward actions deny anonymous and ordinary users before body access, entities, secrets or signing', async () => {
  for (const [user, expected] of [[null, 401], [{ id: 'member', role: 'user' }, 403]]) {
    globalThis.hostedAuthFixture = { auth: { me: async () => user }, get asServiceRole() { throw new Error('PRIVILEGE_BEFORE_AUTH'); } };
    for (const action of ['status', 'configure', 'register', 'setEnabled', 'run']) {
      let read = false;
      const response = await handle({ method: 'POST', text: async () => { read = true; return JSON.stringify({ action }); } });
      assert.equal(response.status, expected); assert.equal(read, false);
    }
  }
});
test('status and emergency pause work with unavailable signer and RPC, preserving pending bytes privately', async () => {
  const f = memoryEntities();
  f.state.solRewards.pending = { id: 'saved', signature: 'signature', sourceMint: f.state.solRewards.sources[0].mint, purpose: 'collection', signedTransaction: 'PRIVATE_SIGNED_BYTES', messageBase64: 'PRIVATE_MESSAGE' };
  globalThis.hostedAuthFixture = { auth: { me: async () => ({ id: 'admin', role: 'admin' }) }, asServiceRole: { entities: f.db } };
  const status = await handle(request({ action: 'status' }));
  assert.equal(status.status, 200); const publicData = await status.json();
  assert.equal(publicData.pending.signature, 'signature'); assert.doesNotMatch(JSON.stringify(publicData), /PRIVATE_/);
  const paused = await handle(request({ action: 'setEnabled', enabled: false }));
  assert.equal(paused.status, 200); assert.equal(f.state.solRewardsEnabled, false);
  assert.equal(f.state.solRewards.pending.signedTransaction, 'PRIVATE_SIGNED_BYTES');
});
test('invalid actions fail before the runtime and operational failures expose only bounded codes', async () => {
  globalThis.hostedAuthFixture = { auth: { me: async () => ({ id: 'admin', role: 'admin' }) } };
  for (const body of [{ action: 'unknown' }, { action: 'setEnabled', enabled: 'true' }, null, []]) assert.equal((await handle(request(body))).status, 400);
  const response = await handle(request({ action: 'run' })), data = await response.json();
  assert.equal(response.status, 409); assert.equal(data.code, 'REWARD_SERVICE_UNAVAILABLE');
  assert.doesNotMatch(JSON.stringify(data), /UNEXPECTED_SIGNER/); assert.ok(data.correlationId);
});
