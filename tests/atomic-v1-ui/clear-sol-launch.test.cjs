const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

const row = { requestId: '12fba678-f3c1-4ed8-90f8-d5ec7080a417',walletAddress: 'wallet',sourceMint: 'mintBULL',phase: 'prepared',signature: null,outcome: null };
function harness(t,{ status = { ...row },retire = { ...row,phase: 'retired' },failStorage = false } = {}) {
  const calls = [],removed = [],data = new Map(); let wallet = row.walletAddress;
  const previous = Object.getOwnPropertyDescriptor(globalThis,'localStorage');
  Object.defineProperty(globalThis,'localStorage',{ configurable: true,value: {
    getItem: key => data.get(key) ?? null,
    setItem: (key,value) => { if (failStorage) throw new Error('Storage full'); data.set(key,value); },
  } });
  t.after(() => { if (previous) Object.defineProperty(globalThis,'localStorage',previous); else delete globalThis.localStorage; });
  const source = fs.readFileSync(path.resolve(__dirname,'../../src/lib/clearSolLaunch.js'),'utf8');
  const code = ts.transpileModule(source,{ compilerOptions: { module: ts.ModuleKind.CommonJS,target: ts.ScriptTarget.ES2022 } }).outputText;
  const mod = { exports: {} };
  new Function('require','module','exports',code)(name => {
    assert.equal(name,'@/lib/solRewardsBrowser');
    return { invokeSolLaunch: async request => {
      calls.push(request.action);
      const value = request.action === 'status' ? status : retire;
      if (value instanceof Error) throw value;
      return typeof value === 'function' ? value() : value;
    },removeRetiredSolLaunch: (...args) => removed.push(args) };
  },mod,mod.exports);
  return { ...mod.exports,calls,removed,data,currentWallet: () => wallet,changeWallet: () => { wallet = 'different-wallet'; } };
}

test('clear removes a local record only after matching unsigned retirement; history hiding is retired-only',async t => {
  const h = harness(t);
  await h.clearSolLaunch(row,h.currentWallet);
  assert.deepEqual(h.calls,['status','retire']); assert.deepEqual(h.removed,[[row.walletAddress,row.requestId]]);
  assert.equal(h.isCleared({ ...row,phase: 'retired' }),true);
  for (const phase of ['prepared','signing','signed','quarantined','finalized']) assert.equal(h.isCleared({ ...row,phase }),false);
});

test('already retired evidence clears without another retirement request',async t => {
  const h = harness(t,{ status: { ...row,phase: 'retired' } });
  await h.clearSolLaunch(row,h.currentWallet);
  assert.deepEqual(h.calls,['status']); assert.equal(h.removed.length,1);
});

test('signed, finalized, quarantined or uncertain local attempts cannot issue clear requests',async t => {
  const h = harness(t);
  for (const patch of [{ phase: 'signed' },{ phase: 'quarantined' },{ phase: 'finalized' },{ signature: 'signature' },{ outcome: 'unknown' }]) {
    await assert.rejects(h.clearSolLaunch({ ...row,...patch },h.currentWallet),/stay available for recovery/);
  }
  assert.deepEqual(h.calls,[]); assert.deepEqual(h.removed,[]); assert.equal(h.data.size,0);
});

test('missing, changed or newly signed server evidence preserves local recovery',async t => {
  for (const status of [new Error('MINT_RESERVATION_NOT_FOUND'),{ ...row,phase: 'signed',signature: 'signature' },{ ...row,sourceMint: 'anotherBULL' },{ ...row,walletAddress: 'different-wallet' },{ ...row,requestId: 'different-request' }]) {
    await t.test(String(status.message || status.phase),async t => {
      const h = harness(t,{ status });
      await assert.rejects(h.clearSolLaunch(row,h.currentWallet));
      assert.deepEqual(h.calls,['status']); assert.deepEqual(h.removed,[]); assert.equal(h.data.size,0);
    });
  }
});

test('wallet switch or uncertain retirement response cannot remove the saved attempt',async t => {
  for (const scenario of ['wallet-switch','lost-response','wrong-mint','signed-response','storage-full']) await t.test(scenario,async t => {
    let h;
    const retire = scenario === 'wallet-switch' ? () => { h.changeWallet(); return { ...row,phase: 'retired' }; }
      : scenario === 'lost-response' ? new Error('Connection lost')
      : { ...row,phase: 'retired',...(scenario === 'wrong-mint' ? { sourceMint: 'otherBULL' } : {}),...(scenario === 'signed-response' ? { signature: 'signature' } : {}) };
    h = harness(t,{ retire,failStorage: scenario === 'storage-full' });
    await assert.rejects(h.clearSolLaunch(row,h.currentWallet));
    assert.deepEqual(h.removed,[]); assert.equal(h.data.size,0);
  });
});
