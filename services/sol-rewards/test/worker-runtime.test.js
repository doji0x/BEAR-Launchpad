import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import pg from 'pg';
import { cashFixture } from './cash-fixtures.js';
import { workerFixture, purchaseExecution } from './worker-fixtures.js';
import { createWorkerRuntimeStore } from '../src/worker-runtime-store.js';
import { createWorkerScheduler } from '../src/worker-scheduler.js';
import { createWorkerBuilder, workerApprovalQuery } from '../src/worker-builder.js';
import { createWorkerDelivery } from '../src/worker-delivery.js';
import { createEnvironmentWorkerSigner } from '../src/worker-env-custody.js';
import { createWorkerSignerServer, createWorkerSignerClient } from '../src/worker-signer-http.js';
import { assertRuntimeRole } from '../src/runtime-config.js';
import { verifyAuditPage } from '../src/journal.js';
import { RewardError } from '../../../base44/shared/solRewards/primitives.js';

let admin, owner, options; const pools = {};
before(async () => {
  options = JSON.parse(process.env.BULLPAD_TEST_DATABASE_CONFIG); assert.equal(options.host, '127.0.0.1');
  admin = new pg.Pool(options); await admin.query('CREATE DATABASE bullpad_worker_runtime');
  options = { ...options, database: 'bullpad_worker_runtime' }; owner = new pg.Pool(options);
  for (const file of ['001_foundation.sql','002_launch_evidence.sql','003_mint_custody.sql','004_reward_history.sql','005_funding_qualification.sql','006_funding_reassessment.sql','007_shared_cash.sql','008_fee_attribution.sql','009_worker_execution.sql','010_worker_env_custody.sql','011_worker_runtime.sql']) await owner.query(await readFile(new URL(`../migrations/${file}`, import.meta.url), 'utf8'));
  for (const role of ['writer','reader','receipt_indexer','funding_reviewer','cash_reconciler','cash_reserver','fee_historian','worker_builder','worker_signer','worker_delivery','scheduler']) {
    if (!(await admin.query('SELECT 1 FROM pg_roles WHERE rolname=$1', [`sol_rewards_${role}`])).rowCount) await admin.query(`CREATE ROLE sol_rewards_${role} NOLOGIN`);
    pools[role] = new pg.Pool({ ...options, options: `-c role=sol_rewards_${role}` });
  }
  for (const file of ['worker-grants.sql','receipt-grants.sql','funding-grants.sql','reassessment-grants.sql','cash-grants.sql','history-grants.sql','execution-grants.sql','env-custody-grants.sql','runtime-grants.sql']) await owner.query(await readFile(new URL(`../migrations/${file}`, import.meta.url), 'utf8'));
});
after(async () => {
  await Promise.all([owner, ...Object.values(pools)].map(pool => pool?.end()));
  if (admin) { await admin.query('DROP DATABASE bullpad_worker_runtime'); await admin.query('DROP ROLE IF EXISTS runtime_test_login'); await admin.end(); }
});
const settings = { executionEnabled: true, intervalSeconds: 300, tickSeconds: 5, sourcesPerTick: 10, historySteps: 10, pageSize: 100, bindingsPerSource: 10,
  minimumCollectionLamports: '1000000', minimumPurchaseLamports: '1000000', maximumPurchaseLamports: '1000000', feeCeilingLamports: '10000', rentCeilingLamports: '20000000' };
const terms = purpose => ({ purpose, principalLamports: purpose === 'collection' ? '0' : '1000000', feeCeilingLamports: settings.feeCeilingLamports, rentCeilingLamports: settings.rentCeilingLamports });
const source = async mint => (await owner.query('SELECT * FROM sol_rewards.reward_sources WHERE source_mint=$1', [mint])).rows[0];
async function fixture() {
  const f = await cashFixture({ owner, indexerPool: pools.receipt_indexer, cashPool: pools.cash_reconciler, reserverPool: pools.cash_reserver,
    count: 1, curveFee: 100000000n, policyPatch: { maximumPriceImpactBps: 500 } }); await f.ready();
  return { ...f, source: await source(f.sources[0].intent.sourceMint), store: createWorkerRuntimeStore({ pool: pools.scheduler, workerAddress: f.workerAddress }) };
}
function lostCommit(pool) {
  let fired = false;
  return { query: pool.query.bind(pool), connect: async () => {
    const client = await pool.connect(); let inserted = false;
    return { release: client.release.bind(client), query: async (sql, args) => {
      const result = await client.query(sql, args); if (sql.includes('INSERT INTO sol_rewards.runtime_cycles(')) inserted = true;
      if (sql === 'COMMIT' && inserted && !fired) { fired = true; throw new Error('FIXTURE_COMMIT_RESPONSE_LOST'); } return result;
    } };
  } };
}
test('wallet lease permits one replica; takeover fences old writes and release', async () => {
  const f = await fixture(), leases = await Promise.all(Array.from({ length: 8 }, () => f.store.acquire(crypto.randomUUID())));
  assert.equal(leases.filter(Boolean).length, 1); const old = leases.find(Boolean);
  await owner.query("UPDATE sol_rewards.runtime_leases SET lease_until=clock_timestamp()-interval '1 second' WHERE worker_address=$1", [f.workerAddress]);
  const next = await f.store.acquire(crypto.randomUUID()); assert.equal(BigInt(next.epoch), BigInt(old.epoch) + 1n);
  await assert.rejects(f.store.plan(old, f.source, terms('child'), 300), /RUNTIME_LEASE_LOST/);
  await assert.rejects(f.store.renew(old), /RUNTIME_LEASE_LOST/);
  await f.store.release(old); await f.store.renew(next); await f.store.release(next);
});
test('lost cycle COMMIT response and concurrent planning preserve one immutable ID and economics', async () => {
  const f = await fixture(), lease = await f.store.acquire(crypto.randomUUID());
  const uncertain = createWorkerRuntimeStore({ pool: lostCommit(pools.scheduler), workerAddress: f.workerAddress });
  await assert.rejects(uncertain.plan(lease, f.source, terms('child'), 300), /FIXTURE_COMMIT_RESPONSE_LOST/);
  const cycles = await Promise.all(Array.from({ length: 8 }, () => f.store.plan(lease, f.source, { ...terms('child'), principalLamports: '2000000' }, 300)));
  assert.equal(new Set(cycles.map(c => c.cycle_id)).size, 1); assert.equal(cycles[0].principal_lamports, '1000000');
  await assert.rejects(pools.scheduler.query('UPDATE sol_rewards.runtime_cycles SET principal_lamports=5 WHERE cycle_id=$1', [cycles[0].cycle_id]), /permission denied/);
  await assert.rejects(owner.query('UPDATE sol_rewards.runtime_cycles SET principal_lamports=5 WHERE cycle_id=$1', [cycles[0].cycle_id]), /HISTORY_IS_APPEND_ONLY/);
  await assert.rejects(f.store.finish(lease, cycles[0]), /RUNTIME_CYCLE_UNRESOLVED/);
  await f.store.release(lease);
});
test('scheduler cannot access keys, signed bytes, change locks or release financial reservations', async () => {
  for (const table of ['worker_custody_signatures', 'worker_signed_transactions', 'mint_keys', 'worker_approvals']) {
    await assert.rejects(pools.scheduler.query(`SELECT * FROM sol_rewards.${table}`), /permission denied|does not exist/);
  }
  await assert.rejects(pools.scheduler.query("UPDATE sol_rewards.cash_reservation_state SET status='cancelled'"), /permission denied/);
  await assert.rejects(pools.scheduler.query('UPDATE sol_rewards.coin_state SET lock_verified=true'), /permission denied/);
});
test('qualified budget subtracts unresolved reservations and does not include a collection estimate', async () => {
  const f = await fixture();
  assert.equal(await f.store.eligible(f.source.source_mint, 'child'), 74000000n);
  const lease = await f.store.acquire(crypto.randomUUID()), cycle = await f.store.plan(lease, f.source, terms('child'), 300);
  await f.reserver.reserve({ reservationId: cycle.cycle_id, sourceMint: cycle.source_mint, ...terms('child') });
  assert.equal(await f.store.eligible(f.source.source_mint, 'child'), 73000000n);
  assert.deepEqual(await f.store.bindings(lease, f.source.source_mint, 10), []);
  await assert.rejects(f.store.finish(lease, cycle), /RUNTIME_CYCLE_UNRESOLVED/);
  await f.reserver.cancelUnsigned({ reservationId: cycle.cycle_id }); await f.store.finish(lease, cycle);
  assert.equal(await f.store.plan(lease, f.source, terms('child'), 300), null);
  await f.store.release(lease);
});
test('persisted source cursor visits 500 sources across restart and wraps without starvation', async () => {
  const f = await cashFixture({ owner, indexerPool: pools.receipt_indexer, cashPool: pools.cash_reconciler, reserverPool: pools.cash_reserver, count: 500 });
  let store = createWorkerRuntimeStore({ pool: pools.scheduler, workerAddress: f.workerAddress });
  const seen = [];
  for (let i = 0; i < 20; i++) {
    const lease = await store.acquire(crypto.randomUUID()); seen.push(...(await store.sources(lease, 25)).map(s => s.source_mint)); await store.release(lease);
    store = createWorkerRuntimeStore({ pool: pools.scheduler, workerAddress: f.workerAddress });
  }
  assert.equal(new Set(seen).size, 500);
  const lease = await store.acquire(crypto.randomUUID()); assert.equal((await store.sources(lease, 25))[0].source_mint, seen[0]); await store.release(lease);
});
test('bounded binding visits rotate across failed or interrupted certificates', async () => {
  const f = await fixture();
  for (let i = 0; i < 5; i++) await f.addReward(0, { slot: 250 + i, curveFee: BigInt(10000 + i * 100) });
  await f.indexRewards(); await f.finishCash();
  const lease = await f.store.acquire(crypto.randomUUID()), seen = [];
  // Do not bind the visited candidates: model repeated RPC failures/crashes.
  for (let i = 0; i < 5; i++) seen.push(...(await f.store.bindings(lease, f.source.source_mint, 1)).map(r => r.receipt_id));
  assert.equal(new Set(seen).size, 5); await f.store.release(lease);
});
test('scheduler error journal rejects provider text and suppresses unchanged repeated failures', async () => {
  const f = await fixture(), lease = await f.store.acquire(crypto.randomUUID()), cycle = await f.store.plan(lease, f.source, terms('child'), 300);
  for (let i = 0; i < 3; i++) await f.store.waiting(lease, cycle, new Error('private-key-and-provider-URL'));
  await f.store.waiting(lease, cycle, new RewardError('PRIVATE_SIGNER_UNAVAILABLE'));
  const events = (await owner.query("SELECT * FROM sol_rewards.audit_events WHERE aggregate_id=$1 AND envelope->>'eventType' LIKE 'runtime.%' ORDER BY sequence", [`mainnet-beta:${f.source.source_mint}`])).rows;
  assert.equal(events.filter(e => e.envelope.eventType === 'runtime.waiting').length, 2);
  assert.equal(JSON.stringify(events).includes('private-key'), false);
  const all = (await owner.query('SELECT * FROM sol_rewards.audit_events WHERE aggregate_id=$1 ORDER BY sequence', [`mainnet-beta:${f.source.source_mint}`])).rows;
  await verifyAuditPage(all); await f.store.release(lease);
});
for (const purpose of ['collection', 'official', 'child']) test(`scheduler executes ${purpose} through the real SDK, private HTTP custody and persisted delivery`, async t => {
  const f = await fixture(), market = await workerFixture({ baseFixture: f.sources[0], wallet: f.wallet, purpose });
  const connection = { ...market.connection, getTransaction: f.connection.getTransaction, getSignaturesForAddress: f.connection.getSignaturesForAddress,
    getMultipleAccountsInfoAndContext: keys => keys.length === 10 ? f.connection.getMultipleAccountsInfoAndContext(keys) : market.connection.getMultipleAccountsInfoAndContext(keys),
    getAccountInfoAndContext: (key, options) => key.toBase58() === f.workerAddress ? f.connection.getAccountInfoAndContext(key, options) : market.connection.getAccountInfoAndContext(key, options) };
  const signer = createEnvironmentWorkerSigner({ pool: pools.worker_signer, connection, workerAddress: f.workerAddress,
    env: { WORKER_WALLET: JSON.stringify([...f.wallet.secretKey]) }, allowSigning: true });
  let signingCalls = 0;
  const http = createWorkerSignerServer({ pool: pools.worker_signer, workerAddress: f.workerAddress, token: 'd'.repeat(64), signer: {
    ...signer, signApproved: async input => { signingCalls++; const result = await signer.signApproved(input); if (purpose === 'child') throw new Error('lost-response-after-signing'); return result; },
  } });
  const { port } = await http.listen(); t.after(() => http.close());
  const client = createWorkerSignerClient({ url: `http://127.0.0.1:${port}`, token: 'd'.repeat(64) });
  const builder = createWorkerBuilder({ pool: pools.worker_builder, connection, lookupAddresses: [market.table.key.toBase58()] });
  const delivery = createWorkerDelivery({ pool: pools.worker_delivery, connection, allowBroadcast: true });
  const dependencies = { workerAddress: f.workerAddress, store: { ...f.store, eligible: (mint, p) => p === purpose ? f.store.eligible(mint, p) : 0n },
    cash: f.observer, credits: f.credits, historicalCash: { bind: async () => assert.fail('fixture already bound') }, reservations: f.reserver,
    // These sources were indexed and bound by f.ready(). History-specific
    // qualification is exercised separately by the existing historian suite.
    receipts: { step: async () => ({ status: 'caught_up' }) }, history: { open: async () => {}, step: async () => ({ status: 'caught_up' }) },
    builder, signer: client, delivery, previewCollection: async () => ({ estimatedGrossLamports: purpose === 'collection' ? '10000000' : '0' }), settings };
  let scheduler = createWorkerScheduler(dependencies); const report = await scheduler.tick(); assert.equal(report.cashReady, true);
  const cycles = await f.store.active(f.source.source_mint); assert.equal(cycles.length, 1); const cycle = cycles[0];
  assert.equal(cycle.purpose, purpose); assert.equal(cycle.outcome, purpose === 'child' ? 'signed' : 'pending'); assert.equal(signingCalls, 1);
  assert.equal((await owner.query('SELECT count(*)::int n FROM sol_rewards.worker_custody_signatures WHERE attempt_id=$1', [cycle.cycle_id])).rows[0].n, 1);
  if (purpose !== 'child') {
    const sent = Buffer.from(market.state.sends[0]);
    await owner.query("UPDATE sol_rewards.worker_attempt_state SET available_at=clock_timestamp()-interval '1 second' WHERE attempt_id=$1", [cycle.cycle_id]);
    await scheduler.tick(); assert.equal(market.state.sends.length, 2); assert.ok(sent.equals(market.state.sends[1])); assert.equal(signingCalls, 1);
  }
  await scheduler.stop();
  scheduler = createWorkerScheduler({ ...dependencies, settings: { ...settings, executionEnabled: false } });
  const beforeSends = market.state.sends.length; await scheduler.tick();
  assert.equal(signingCalls, 1); assert.equal(market.state.sends.length, beforeSends);
  assert.equal((await f.store.active(f.source.source_mint))[0].cycle_id, cycle.cycle_id);
  await scheduler.stop();
  if (purpose === 'child') {
    const row = (await owner.query(`${workerApprovalQuery} WHERE a.attempt_id=$1`, [cycle.cycle_id])).rows[0];
    const tx = await purchaseExecution(market, row), post = [...tx.meta.postBalances], cost = BigInt(tx.meta.preBalances[0] - tx.meta.postBalances[0]);
    f.add(tx, -cost); const workerPost = tx.meta.postBalances[0]; tx.meta.postBalances = post; tx.meta.postBalances[0] = workerPost; f.state.bankSlot = 501;
    market.state.status = { slot: 501, confirmationStatus: 'finalized', err: null };
    scheduler = createWorkerScheduler({ ...dependencies, settings: { ...settings, executionEnabled: false } });
    await scheduler.tick(); assert.equal((await f.store.active(f.source.source_mint)).length, 0);
    assert.equal((await f.store.status()).finished, 1); assert.equal(signingCalls, 1); await scheduler.stop();
  }
});
test('startup role check rejects owner logins and signer membership in coordinator credentials', async () => {
  await assert.rejects(assertRuntimeRole(pools.scheduler, 'scheduler'), /RUNTIME_DATABASE_ROLE_UNSAFE/);
  const password = crypto.randomUUID();
  // UUID-only test password, on a disposable loopback database.
  await admin.query(`CREATE ROLE runtime_test_login LOGIN PASSWORD '${password}'`);
  await admin.query('GRANT sol_rewards_scheduler TO runtime_test_login');
  const pool = new pg.Pool({ ...options, user: 'runtime_test_login', password, options: '-c role=sol_rewards_scheduler' });
  try {
    await assertRuntimeRole(pool, 'scheduler');
    await admin.query('GRANT sol_rewards_worker_signer TO runtime_test_login');
    await assert.rejects(assertRuntimeRole(pool, 'scheduler'), /RUNTIME_DATABASE_ROLE_UNSAFE/);
  } finally { await pool.end(); }
});
