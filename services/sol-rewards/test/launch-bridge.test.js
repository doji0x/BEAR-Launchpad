import test from 'node:test';
import assert from 'node:assert/strict';
import { createLaunchBridge } from '../../../base44/shared/solRewards/launchBridge.js';
import { validateAuditEvent } from '../../../base44/shared/solRewards/audit.js';
const request = body => new Request('https://app.example/functions/solRewardsLaunch',{ method: 'POST',headers: { 'content-type': 'application/json' },body: JSON.stringify(body) });
const user = { id: 'admin-identity',role: 'admin' };
const secrets = { BASE44_APP_ID: 'test-app',SOL_REWARDS_LAUNCH_URL: 'https://launch.example',SOL_REWARDS_LAUNCH_TOKEN: 'a'.repeat(64) };

test('Base44 bridge authorizes before parsing, secret access or upstream calls', async () => {
  for (const me of [null,{ id: 'x',role: 'user' }]) {
    const logs = []; let secretsRead = 0,calls = 0;
    const bridge = createLaunchBridge({ createClient: () => ({ auth: { me: async () => me } }),readSecret: () => { secretsRead++; },fetchImpl: () => { calls++; },log: value => logs.push(value) });
    const response = await bridge(new Request('https://app.example',{ method: 'POST',body: '{bad' }));
    assert.equal(response.status,me ? 403 : 401); assert.equal(secretsRead,0); assert.equal(calls,0);
    validateAuditEvent(logs.find(value => value.eventType));
  }
});
test('Base44 bridge derives actor from authenticated account and forwards only an exact allowlisted request', async () => {
  const calls = [],logs = [];
  const bridge = createLaunchBridge({ createClient: () => ({ auth: { me: async () => user } }),readSecret: name => secrets[name],log: value => logs.push(value),fetchImpl: async (...args) => { calls.push(args); return Response.json({ ok: true,result: { launchEnabled: true } }); } });
  assert.equal((await bridge(request({ action: 'options',actorRef: 'attacker' }))).status,409);
  assert.equal(calls.length,0);
  assert.equal((await bridge(request({ action: 'options' }))).status,200);
  assert.equal(calls[0][0],'https://launch.example/v1/launch'); assert.equal(calls[0][1].redirect,'error');
  const body = JSON.parse(calls[0][1].body); assert.match(body.actorRef,/^[a-f0-9]{64}$/); assert.deepEqual(body.request,{ action: 'options' });
  assert.ok(!JSON.stringify(logs).includes(secrets.SOL_REWARDS_LAUNCH_TOKEN)); assert.ok(!JSON.stringify(logs).includes(user.id));
});
test('missing deployment stays paused; credentials, redirected requests and provider errors never reach browser responses', async () => {
  const deps = { createClient: () => ({ auth: { me: async () => user } }),readSecret: () => undefined };
  assert.equal((await (await createLaunchBridge(deps)(request({ action: 'options' }))).json()).launchEnabled,false);
  for (const endpoint of ['http://launch.example','https://secret@launch.example','https://launch.example/?key=secret','https://launch.example/path']) {
    const bridge = createLaunchBridge({ ...deps,readSecret: name => name === 'SOL_REWARDS_LAUNCH_URL' ? endpoint : secrets[name],fetchImpl: () => { throw new Error('must not fetch'); } });
    const response = await bridge(request({ action: 'options' })); assert.equal(response.status,503); assert.ok(!(await response.text()).includes('secret@'));
  }
  const bridge = createLaunchBridge({ ...deps,readSecret: name => secrets[name],fetchImpl: async () => { throw new Error('PRIVATE_CREDENTIAL_SENTINEL'); } });
  const response = await bridge(request({ action: 'options' })); assert.equal(response.status,503); assert.ok(!(await response.text()).includes('SENTINEL'));
});
test('bridge bounds both request and upstream response and does not relay unknown error details', async () => {
  const deps = { createClient: () => ({ auth: { me: async () => user } }),readSecret: name => secrets[name] };
  for (const result of [{ ok: false,code: 'PRIVATE_SENTINEL' },{ ok: true,result: { huge: 'x'.repeat(32769) } }]) {
    const bridge = createLaunchBridge({ ...deps,fetchImpl: async () => Response.json(result) });
    const response = await bridge(request({ action: 'options' })); assert.equal(response.status,503); assert.ok(!(await response.text()).includes('PRIVATE_SENTINEL'));
  }
  let called = false;
  const bridge = createLaunchBridge({ ...deps,fetchImpl: () => { called = true; } });
  assert.equal((await bridge(request({ action: 'options',large: 'x'.repeat(9000) }))).status,409); assert.equal(called,false);
});
