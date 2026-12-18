import test from 'node:test';
import assert from 'node:assert/strict';
import { createHostedStore } from '../../../base44/shared/solRewards/hostedStore.js';
import { runHostedRewards } from '../../../base44/shared/solRewards/hostedRunner.js';
import { emptySource, hostedConfiguration, nextHostedAction, protectedRewards, publicHostedState, settleHosted, sourceBudget } from '../../../base44/shared/solRewards/hostedCore.js';
import { hostedRewardAction } from '../../../base44/shared/solRewards/hostedController.js';
import { NOW, hostedData, memoryEntities, resultFor } from './hosted-fixtures.js';
import { mint } from './fixtures.js';
import { createClaimRunner } from '../../../base44/shared/creatorClaimRun.js';
import { createRewardCycleRunner } from '../../../base44/shared/rewardCycleRunner.js';
import { CLAIM_WALLET } from '../../../base44/shared/creatorClaimsCore.js';

function worker(f, options = {}) {
  let clock = NOW, preparations = 0;
  const broadcasts = [], receipts = new Map(), events = [];
  const chain = {
    assertWallet: () => {},
    prepare: async action => {
      preparations++;
      if (options.prepare) return options.prepare(action);
      return { signature: `signature-${preparations}`, signedTransaction: `bytes-${preparations}`, messageBase64: 'private-message' };
    },
    reconcile: async pending => receipts.get(pending.signature) || null,
    broadcast: async pending => {
      broadcasts.push(structuredClone(pending));
      if (!options.unconfirmed) receipts.set(pending.signature, resultFor(pending, pending.purpose === 'collection'
        ? { received: '9900', qualified: '9000' } : { spent: pending.principal, burned: '123' }));
    },
  };
  const run = () => runHostedRewards({ store: createHostedStore(f.db, () => clock), chain, now: () => clock, timeLimit: 5000,
    wait: async ms => { clock += ms; }, log: event => events.push(event) });
  return { run, chain, receipts, broadcasts, events, get preparations() { return preparations; } };
}

test('Base44 cycle claims then buys and atomically burns both allocations with isolated cumulative carry', async () => {
  const f = memoryEntities(), w = worker(f);
  await w.run();
  const s = f.state.solRewards.sources[0];
  assert.deepEqual([s.received, s.qualified, s.held, s.officialSpent, s.childSpent], ['9900', '9000', '900', '1500', '7400']);
  assert.equal(protectedRewards(f.state.solRewards), '900');
  assert.equal(f.state.solRewards.daily['2026-12-17'], '8900');
  assert.equal(f.records.length, 3);
  assert.deepEqual(w.broadcasts.map(row => row.purpose), ['collection', 'official', 'child']);
  assert.equal(new Set(w.broadcasts.slice(1).map(row => row.targetMint)).size, 1, 'official coin receives both allocations for its rewards');
  await w.run();
  assert.equal(f.records.length, 3, 'same finalized claim cannot be credited twice');
  assert.equal(w.events.filter(row => row.event === 'rewards.settled').length, 3);
  assert.doesNotMatch(JSON.stringify(w.events), /bytes-|private-message/);
});
test('tiny receipts preserve fractional allocations, held funds never buy, and sources cannot borrow', () => {
  const data = hostedData(), s = data.sources[0];
  Object.assign(s, { received: '91', qualified: '1', held: '90' });
  assert.deepEqual(sourceBudget(s), { official: '0', child: '0', operations: '0', protected: '91' });
  Object.assign(s, { received: '180', qualified: '90' });
  assert.deepEqual(sourceBudget(s), { official: '15', child: '74', operations: '1', protected: '179' });
  data.sources.push(emptySource(mint(2), new Date(NOW).toISOString())); data.cursor = 1;
  assert.equal(nextHostedAction(data, NOW).purpose, 'collection');
  assert.equal(nextHostedAction(data, NOW).sourceMint, mint(2));
});
test('global daily ceiling, purchase ceiling and submission day remain exact across midnight', () => {
  const data = hostedData(), s = data.sources[0];
  Object.assign(s, { received: '90000000000', qualified: '90000000000' });
  data.daily['2026-12-17'] = '9999999993';
  const action = nextHostedAction(data, NOW);
  assert.equal(action.principal, '7');
  data.pending = { ...action, id: 'id', signature: 'sig' };
  const next = settleHosted(data, resultFor(data.pending, { spent: '7', burned: '5' }), '2026-12-18T00:00:01.000Z');
  assert.equal(next.daily['2026-12-17'], '10000000000');
  assert.equal(next.daily['2026-12-18'], '7');
  assert.equal(nextHostedAction(next, Date.parse('2026-12-18T00:00:01Z')).principal, '1000000000');
  assert.throws(() => settleHosted(data, resultFor(data.pending, { sourceMint: mint(2) }), new Date(NOW).toISOString()), /SAVED_TRANSACTION_CHANGED/);
});
test('one exact-id lease excludes concurrent workers and stale revisions or expired leases cannot commit', async () => {
  const f = memoryEntities(), a = createHostedStore(f.db, () => NOW), b = createHostedStore(f.db, () => NOW);
  assert.deepEqual((await Promise.all([a.acquire(), b.acquire()])).sort(), [false, true]);
  const store = await a.owned().then(() => a).catch(() => b), state = await store.owned();
  await store.commit(state, state.solRewards);
  await assert.rejects(store.commit(state, state.solRewards), /WORKER_STATE_CHANGED/);
  f.state.lockUntil = new Date(NOW - 1).toISOString();
  await assert.rejects(store.owned(), /WORKER_LEASE_LOST/);
  assert.ok(f.writes.every(write => write.query.id === 'control'));
});
test('legacy requests that began before migration recheck ownership under the shared lock', async () => {
  const migrated = { solRewards: hostedData(), lockToken: 'lease', lockUntil: new Date(NOW + 600000).toISOString() };
  let released = 0;
  const deps = { getBuybackState: async () => migrated, acquireBuybackLock: async () => migrated,
    releaseBuybackLock: async () => { released++; }, now: () => NOW,
    prepareCreatorClaim: () => { throw new Error('Unexpected legacy signing'); } };
  const ctx = { db: {}, wallet: { publicKey: { toBase58: () => CLAIM_WALLET } } };
  assert.equal((await createClaimRunner(deps)(ctx, 'claim')).skipped, true);
  assert.equal((await createRewardCycleRunner(deps)(ctx)).skipped, true);
  assert.equal(released, 2);
});
test('pause during preparation prevents the save and broadcast', async () => {
  const f = memoryEntities(), w = worker(f, { prepare: async () => {
    await hostedRewardAction({ db: f.db, body: { action: 'setEnabled', enabled: false }, now: () => NOW });
    return { signature: 'saved', signedTransaction: 'bytes' };
  } });
  await assert.rejects(w.run(), /WORKER_STATE_CHANGED/);
  assert.equal(w.broadcasts.length, 0); assert.equal(f.state.solRewards.pending, null);
});
test('uncertain save response keeps the exact signed transaction and never broadcasts before persistence is confirmed', async () => {
  const f = memoryEntities(), w = worker(f); f.failures.afterPendingCommit = true;
  await assert.rejects(w.run(), /SAVE_RESPONSE_LOST/);
  assert.equal(w.broadcasts.length, 0); const signature = f.state.solRewards.pending.signature;
  await w.run(); assert.equal(w.broadcasts[0].signature, signature);
  assert.equal(f.records.filter(row => row.signature === signature).length, 1);
});
test('a durable intent is required before signing and a lost intent-save response cannot reach the signer', async () => {
  const f = memoryEntities(), w = worker(f); f.failures.afterCommit = true;
  await assert.rejects(w.run(), /SAVE_RESPONSE_LOST/);
  assert.equal(w.preparations, 0); assert.equal(w.broadcasts.length, 0);
  assert.equal(f.state.solRewards.lastPreparation.purpose, 'collection');
  assert.equal(f.state.solRewards.pending, null);
  await w.run(); assert.equal(f.records.length, 3);
});
test('ambiguous submission rebroadcasts identical bytes and a paused worker can settle without sending', async () => {
  const f = memoryEntities(), w = worker(f, { unconfirmed: true });
  await w.run();
  assert.equal(w.preparations, 1); assert.ok(w.broadcasts.length > 1);
  assert.equal(new Set(w.broadcasts.map(row => row.signedTransaction)).size, 1);
  f.state.solRewardsEnabled = false; const sent = w.broadcasts.length, pending = f.state.solRewards.pending;
  await w.run(); assert.equal(w.broadcasts.length, sent); assert.ok(f.state.solRewards.pending);
  w.receipts.set(pending.signature, resultFor(pending, { received: '90', qualified: '90' }));
  await w.run(); assert.equal(w.broadcasts.length, sent); assert.equal(f.state.solRewards.pending, null);
  assert.equal(f.state.solRewards.sources[0].qualified, '90');
  assert.doesNotMatch(JSON.stringify(publicHostedState(f.state)), /bytes-|private-message/);
});
test('audit saved before a crash is reused and financial credit is applied once', async () => {
  const f = memoryEntities(), w = worker(f); f.failures.afterReceipt = true;
  await assert.rejects(w.run(), /RECEIPT_RESPONSE_LOST/);
  assert.equal(f.records.length, 1); assert.equal(f.state.solRewards.sources[0].received, '0');
  await w.run(); assert.equal(f.records.length, 3); assert.equal(f.state.solRewards.sources[0].received, '9900');
});
test('failed or expired purchases preserve principal; fee-only losses do not create reward budget', () => {
  for (const outcome of ['failed', 'expired']) {
    const data = hostedData(); Object.assign(data.sources[0], { qualified: '90', received: '90' });
    data.pending = { ...nextHostedAction(data, NOW), id: 'id', signature: 'sig' };
    const next = settleHosted(data, resultFor(data.pending, { outcome, fee: outcome === 'failed' ? '5' : '0', rent: '0' }), new Date(NOW).toISOString());
    assert.equal(next.sources[0].officialSpent, '0'); assert.equal(next.pending, null);
    assert.deepEqual(next.daily, {});
  }
});
test('admin configuration verifies existing locked identity, stays paused and preserves historical records', async () => {
  const f = memoryEntities(null); f.state.solRewardsEnabled = false;
  const data = hostedData(), p = data.config.policy;
  const settings = { officialMint: p.officialMint, operatingFloorLamports: p.operatingFloorLamports,
    maximumCycleSpendLamports: p.maximumCycleSpendLamports, maximumDailySpendLamports: p.maximumDailySpendLamports,
    maximumPriorityFeeLamports: p.maximumPriorityFeeLamports, maximumSlippageBps: p.maximumSlippageBps,
    maximumPriceImpactBps: p.maximumPriceImpactBps, minimumCollectionLamports: '1', minimumPurchaseLamports: '1', lookupAddresses: [] };
  const verified = [], runtime = { workerAddress: p.workerAddress, chain: { capturePrograms: async () => ['pins'],
    verifySource: async source => verified.push(source), lookupTables: async () => [], assertWallet: () => {} } };
  const act = body => hostedRewardAction({ db: f.db, runtime, body, now: () => NOW });
  f.db.BurnRewardCycle.filter = async () => [{ status: 'pending' }];
  await assert.rejects(act({ action: 'configure', settings }), /LEGACY_RECONCILIATION_REQUIRED/);
  assert.equal(f.state.solRewards, undefined);
  f.db.BurnRewardCycle.filter = async () => [];
  await act({ action: 'configure', settings }); assert.equal(f.state.solRewardsEnabled, false);
  assert.equal(f.state.automationEnabled, false); assert.ok(verified.includes(p.officialMint));
  await act({ action: 'register', sourceMint: mint(2) }); await act({ action: 'register', sourceMint: mint(2) });
  assert.equal(f.state.solRewards.sources.length, 2);
  await assert.rejects(act({ action: 'configure', settings: { ...settings, officialMint: mint(3) } }), /REWARD_IDENTITY_IMMUTABLE/);
  await assert.rejects(hostedConfiguration({ ...settings, maximumCycleSpendLamports: '1.5' }, p.workerAddress));
});
