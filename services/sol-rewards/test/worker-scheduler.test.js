import test from 'node:test';
import assert from 'node:assert/strict';
import { createWorkerScheduler } from '../src/worker-scheduler.js';
import { publicKey } from './fixtures.js';
const workerAddress = publicKey('runtime-worker');
const settings = { executionEnabled: true, intervalSeconds: 300, tickSeconds: 5, sourcesPerTick: 10, historySteps: 3, pageSize: 100, bindingsPerSource: 10,
  minimumCollectionLamports: '1000000', minimumPurchaseLamports: '1000000', maximumPurchaseLamports: '2000000', feeCeilingLamports: '10000', rentCeilingLamports: '2000000' };
const source = label => ({ source_mint: publicKey(label), manifest: { workerAddress, maximumCycleSpendLamports: '20000000' } });
function fixture({ cashReady = true, receiptReady = true, historyReady = true, cycles = [], enabled = true } = {}) {
  const calls = [], sources = [source('a'), source('b')], logs = [];
  const dependencies = { workerAddress, settings: { ...settings, executionEnabled: enabled }, log: e => logs.push(e),
    store: { acquire: async () => ({}), release: async () => {}, renew: async () => {}, sources: async () => sources,
      active: async mint => mint === sources[0].source_mint ? cycles : [], bindings: async () => [], eligible: async () => 0n,
      plan: async () => { calls.push('plan'); }, waiting: async () => {}, finish: async () => calls.push('finish'), status: async () => ({}) },
    cash: { step: async () => { calls.push('cash'); return { status: cashReady ? 'caught_up' : 'page_saved' }; } },
    receipts: { step: async () => { calls.push('receipts'); return { status: receiptReady ? 'caught_up' : 'waiting' }; } },
    history: { open: async () => calls.push('history.open'), step: async () => { calls.push('history.step'); return { status: historyReady ? 'caught_up' : 'page_saved' }; } },
    credits: {}, historicalCash: {}, reservations: { reserve: async () => calls.push('reserve') },
    builder: { prepare: async () => calls.push('prepare') }, signer: { signApproved: async () => calls.push('sign'), recoverSigned: async () => calls.push('recover') },
    delivery: { dispatch: async () => calls.push('dispatch'), reconcile: async () => calls.push('reconcile') },
    previewCollection: async () => { calls.push('preview'); return { estimatedGrossLamports: '0' }; },
  };
  return { calls, logs, sources, dependencies };
}
const cycle = outcome => ({ cycle_id: crypto.randomUUID(), source_mint: source('a').source_mint, purpose: 'child', outcome, reservation_status: 'frozen',
  principal_lamports: '1000000', fee_ceiling_lamports: '10000', rent_ceiling_lamports: '2000000' });
for (const blocked of ['cashReady', 'receiptReady', 'historyReady']) test(`${blocked} holds all new spending while signed recovery continues`, async () => {
  const f = fixture({ [blocked]: false, cycles: [cycle('pending')] }), scheduler = createWorkerScheduler(f.dependencies);
  await scheduler.tick(); assert.equal(f.calls.includes('reconcile'), true);
  for (const step of ['plan', 'preview', 'reserve', 'prepare', 'sign', 'dispatch']) assert.equal(f.calls.includes(step), false);
  if (blocked === 'cashReady') assert.equal(f.calls.filter(c => c === 'cash').length, settings.historySteps);
  await scheduler.stop();
});
test('paused scheduler recovers an issued custody result without reserve, prepare, signing or sending', async () => {
  const f = fixture({ enabled: false, cycles: [cycle('signing')] }), scheduler = createWorkerScheduler(f.dependencies);
  await scheduler.tick(); assert.equal(f.calls.includes('recover'), true); assert.equal(f.calls.includes('reconcile'), true);
  for (const step of ['reserve', 'prepare', 'sign', 'dispatch', 'plan', 'preview']) assert.equal(f.calls.includes(step), false);
  await scheduler.stop();
});
test('missing custody result remains held when paused; provider text is bounded', async () => {
  const f = fixture({ enabled: false, cycles: [cycle('signing')] });
  f.dependencies.signer.recoverSigned = async () => { throw new Error('secret-provider-value'); };
  const scheduler = createWorkerScheduler(f.dependencies); await scheduler.tick();
  for (const step of ['sign', 'dispatch', 'finish']) assert.equal(f.calls.includes(step), false);
  assert.equal(JSON.stringify(f.logs).includes('secret-provider-value'), false); await scheduler.stop();
});
test('an unavailable source does not prevent processing another source', async () => {
  const f = fixture();
  f.dependencies.receipts.step = async ({ sourceMint }) => { if (sourceMint === f.sources[0].source_mint) throw new Error('unavailable'); return { status: 'caught_up' }; };
  const scheduler = createWorkerScheduler(f.dependencies), result = await scheduler.tick();
  assert.equal(result.sources, 2); assert.equal(result.failures, 1); assert.equal(f.calls.filter(c => c === 'preview').length, 1); await scheduler.stop();
});
test('concurrent wake/tick requests coalesce into one active traversal', async () => {
  const f = fixture(); let entered, release; const waiting = new Promise(r => { entered = r; }), gate = new Promise(r => { release = r; });
  let acquisitions = 0; f.dependencies.store.acquire = async () => { acquisitions++; entered(); await gate; return {}; };
  const scheduler = createWorkerScheduler(f.dependencies); const first = scheduler.tick(); await waiting;
  assert.equal(scheduler.wake().status, 'busy'); assert.equal(scheduler.tick(), first); release(); await first;
  assert.equal(acquisitions, 1); await scheduler.stop(); assert.equal((await scheduler.tick()).status, 'stopped');
});
test('lease loss before any financial step stops the stale scheduler', async () => {
  const f = fixture({ cycles: [cycle('prepared')] }); let count = 0;
  f.dependencies.store.renew = async () => { if (++count > 1) throw new Error('fixture lease lost'); };
  const scheduler = createWorkerScheduler(f.dependencies); await assert.rejects(scheduler.tick(), /fixture lease lost/);
  for (const step of ['reserve', 'prepare', 'sign', 'dispatch']) assert.equal(f.calls.includes(step), false); await scheduler.stop();
});
