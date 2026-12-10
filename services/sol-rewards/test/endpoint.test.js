import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

const names = ['publicPumpLaunch', 'launchPumpCoin', 'atomicV1PumpLaunch'];
const entries = names.map(name => new URL(`../../../base44/functions/${name}/entry.ts`, import.meta.url).href);
const entry = entries[0];
const mock = new URL('./entry-mocks.js', import.meta.url).href;
// Execute the real handler. Everything beyond authentication is a throwing
// dependency, so a misplaced guard causes a failing status instead of an RPC.
registerHooks({ resolve(specifier, context, next) {
  if (entries.includes(context.parentURL) && !specifier.startsWith('node:') && !specifier.includes('solRewards/')) return { url: mock, shortCircuit: true };
  return next(specifier, context);
} });
const { default: handle } = await import(entry);

test('every publicPumpLaunch action denies direct non-admin HTTP calls before reading the body', async () => {
  const originalLog = console.info; console.info = () => {};
  try {
    for (const action of ['prepare', 'submit', 'resume', 'prepareSharing', 'confirmSharing', 'options', 'check', 'checkNormal', 'deleteSaved', 'confirm']) {
      for (const [user, expected] of [[null, 401], [{ id: 'member', role: 'user' }, 403]]) {
        globalThis.launchAuthFixture = { auth: { me: async () => user }, get asServiceRole() { throw new Error('SERVICE_ROLE_BEFORE_AUTH'); } };
        let bodyRead = false;
        const result = await handle({ method: 'POST', text: async () => { bodyRead = true; return JSON.stringify({ action, role: 'admin', network: 'mainnet-beta' }); } });
        assert.equal(result.status, expected, action); assert.equal(bodyRead, false);
      }
    }
  } finally { console.info = originalLog; }
});
test('authenticated admin reaches ordinary request validation', async () => {
  globalThis.launchAuthFixture = { auth: { me: async () => ({ id: 'admin', role: 'admin' }) } };
  const result = await handle(new Request('https://example.invalid/launch', { method: 'POST', body: JSON.stringify({ action: 'check', network: 'devnet' }) }));
  assert.equal(result.status, 400);
  assert.match((await result.json()).error, /mainnet only/);
});
test('malformed admin requests return 400 before privileged dependencies', async () => {
  globalThis.launchAuthFixture = { auth: { me: async () => ({ id: 'admin', role: 'admin' }) } };
  for (const body of ['{broken', 'null', '[]', '"string"']) {
    const result = await handle(new Request('https://example.invalid/launch', { method: 'POST', body }));
    assert.equal(result.status, 400);
  }
});
test('unexpected backend errors emit only bounded safe codes with a response correlation id', async () => {
  globalThis.launchAuthFixture = { auth: { me: async () => ({ id: 'admin', role: 'admin' }) } };
  const logs = [], previous = console.info; console.info = line => logs.push(JSON.parse(line));
  try {
    const response = await handle({ method: 'POST', text: async () => { throw new Error('sensitive-rpc-credential'); } });
    const body = await response.json();
    assert.equal(response.status, 500); assert.equal(logs[0].correlationId, body.correlationId);
    assert.equal(logs[0].eventType, 'request.failed');
    assert.ok(!JSON.stringify({ body, logs }).includes('sensitive-rpc-credential'));
  } finally { console.info = previous; }
});

for (const [i, name] of names.entries()) {
  const { default: handler } = await import(entries[i]);
  test(`${name}: legacy creation and sharing mutations are blocked before RPC, secrets or signing`, async () => {
    globalThis.launchAuthFixture = { auth: { me: async () => ({ id: 'admin', role: 'admin' }) }, get asServiceRole() { throw new Error('UNEXPECTED_SERVICE_ROLE'); }, get entities() { throw new Error('UNEXPECTED_DATABASE'); } };
    for (const action of ['prepare','submit','launch','size','configureSharing','prepareSharing','deleteSaved','unknown',null]) {
      const response = await handler(new Request('https://example.invalid/launch', { method: 'POST', body: JSON.stringify({ action, network: 'mainnet-beta' }) }));
      assert.equal(response.status, 410, action); assert.equal((await response.json()).code, 'LEGACY_LAUNCH_RETIRED');
    }
    const result = await handler(new Request('https://example.invalid/launch', { method: 'POST', body: JSON.stringify({ action: 'options' }) }));
    assert.equal(result.status, 200);
    const availability = await result.json(); assert.equal(availability.launchEnabled, false); assert.equal(availability.workerAddress, null); assert.equal(availability.officialMint, null);
    assert.deepEqual(availability.creatorRewardSharesBps, { treasury: 1000, worker: 9000 });
  });
  test(`${name}: all actions enforce backend admin identity before body access`, async () => {
    const previous = console.info; console.info = () => {};
    try {
      for (const [user, status] of [[null,401],[{ id: 'member', role: 'user' },403]]) {
        globalThis.launchAuthFixture = { auth: { me: async () => user } };
        let touched = false;
        const response = await handler({ method: 'POST', text: async () => { touched = true; return '{}'; } });
        assert.equal(response.status, status); assert.equal(touched, false);
      }
    } finally { console.info = previous; }
  });
}
for (const name of ['inscribeAgentAsset', 'requestAgentFart', 'publicAtomicV1Launch']) {
  test(`${name}: retired entry cannot call an old hosted endpoint or spend`, async () => {
    const { default: handler } = await import(new URL(`../../../base44/functions/${name}/entry.ts`, import.meta.url));
    const response = await handler(new Request('https://example.invalid/legacy', { method: 'POST', body: '{}' }));
    assert.equal(response.status, 410);
  });
}
