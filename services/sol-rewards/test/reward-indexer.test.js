import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import pg from 'pg';
import bs58 from 'bs58';
import { createRewardIndexer } from '../src/reward-indexer.js';
import { createFundingReassessment } from '../src/funding-reassessment.js';
import { createLedger } from '../src/ledger.js';
import { createInventoryRegistrar, createMintReservations } from '../src/mint-inventory.js';
import { verifyAuditPage } from '../src/journal.js';
import { assertProgramSnapshot } from '../src/program-pins.js';
import { rewardFixture } from './reward-fixtures.js';
import { fundingFixture } from './funding-fixtures.js';
import { launchFixture, key } from './launch-fixtures.js';
import { mint, receipt } from './fixtures.js';
import { validateLaunchIntent } from '../../../base44/shared/solRewards/launchIntent.js';
import { pump } from '../src/pump-adapter.js';
let admin, owner, indexerPool, reviewerPool, reader, options, counter = 20000;
before(async () => {
  assert.ok(process.env.BULLPAD_TEST_DATABASE_CONFIG, 'Use npm test for the disposable PostgreSQL instance.');
  options = JSON.parse(process.env.BULLPAD_TEST_DATABASE_CONFIG); assert.equal(options.host,'127.0.0.1');
  admin = new pg.Pool(options); await admin.query('CREATE DATABASE bullpad_reward_history');
  options = { ...options, database: 'bullpad_reward_history' }; owner = new pg.Pool(options);
  for (const file of ['001_foundation.sql','002_launch_evidence.sql','003_mint_custody.sql','004_reward_history.sql','005_funding_qualification.sql','006_funding_reassessment.sql']) await owner.query(await readFile(new URL(`../migrations/${file}`,import.meta.url),'utf8'));
  for (const role of ['sol_rewards_writer','sol_rewards_reader','sol_rewards_receipt_indexer','sol_rewards_funding_reviewer']) if (!(await admin.query('SELECT 1 FROM pg_roles WHERE rolname=$1',[role])).rowCount) await admin.query(`CREATE ROLE ${role} NOLOGIN`);
  for (const file of ['worker-grants.sql','receipt-grants.sql','funding-grants.sql','reassessment-grants.sql']) await owner.query(await readFile(new URL(`../migrations/${file}`,import.meta.url),'utf8'));
  indexerPool = new pg.Pool({ ...options,options: '-c role=sol_rewards_receipt_indexer' });
  reviewerPool = new pg.Pool({ ...options,options: '-c role=sol_rewards_funding_reviewer' });
  reader = new pg.Pool({ ...options,options: '-c role=sol_rewards_reader' });
});
after(async () => { await Promise.all([owner?.end(),indexerPool?.end(),reviewerPool?.end(),reader?.end()]); if (admin) { await admin.query('DROP DATABASE bullpad_reward_history'); await admin.end(); } });

// Synthetic historical P2 proof for DB setup only. P2/P3 test the real approval
// and lock verifier separately. Every P4 payout uses the real receipt verifier.
async function enroll(f) {
  const { intent, policy, snapshot } = f, actor = 'a'.repeat(64), now = Date.now(), challengeId = crypto.randomUUID();
  await createInventoryRegistrar({ pool: owner })({ sourceMint: intent.sourceMint,keyHandle: crypto.randomUUID(),envelopeHash: 'a'.repeat(64) });
  await createMintReservations({ pool: owner }).reserve({ requestId: intent.requestId,actorRef: (counter++).toString(16).padStart(64,'0'),walletAddress: intent.walletAddress,policy });
  // Use the stored actor for the immutable approval/reservation binding.
  const { rows: [reservation] } = await owner.query('SELECT actor_ref FROM sol_rewards.mint_reservations WHERE request_id=$1',[intent.requestId]);
  const challenge = { challengeId,actorRef: reservation.actor_ref,issuedAt: now-1000,expiresAt: now+299000 };
  const intentHash = (await validateLaunchIntent(intent,policy)).intentHash, deploymentHash = await assertProgramSnapshot(snapshot.pins,snapshot.accounts);
  await owner.query(`INSERT INTO sol_rewards.launch_approvals(request_id,cluster,source_mint,policy_hash,intent_hash,actor_ref,challenge_id,challenge,authorization_signature,authorization_hash,intent,stage,message_base64,message_hash,deployment_hash,program_pins,lookup_tables,last_valid_block_height,simulation_slot,simulation_hash)
    VALUES($1,'mainnet-beta',$2,$3,$4,$5,$6,$7,$8,$9,$10,'create_lock','YQ==',$9,$11,$12,'[]',900,90,$9)`,
  [intent.requestId,intent.sourceMint,intent.policyHash,intentHash,reservation.actor_ref,challengeId,challenge,Buffer.alloc(64).toString('base64'),actor,intent,deploymentHash,JSON.stringify(snapshot.pins)]);
  const launchSignature = bs58.encode(Buffer.concat([key(intent.sourceMint).toBuffer(),key(intent.sourceMint).toBuffer()]));
  await owner.query(`INSERT INTO sol_rewards.launch_lock_proofs(proof_id,cluster,source_mint,request_id,policy_hash,intent_hash,message_hash,deployment_hash,signature,finalized_slot,observed_slot,sharing_config,state_hash,evidence_hash,graduated,sdk_version)
    VALUES($1,'mainnet-beta',$2,$3,$4,$5,$6,$7,$8,100,100,$9,$6,$6,false,'4.1.0')`,
  [crypto.randomUUID(),intent.sourceMint,intent.requestId,intent.policyHash,intentHash,actor,deploymentHash,launchSignature,pump.feeSharingConfigPda(key(intent.sourceMint)).toBase58()]);
  await owner.query('UPDATE sol_rewards.coin_state SET lock_verified=true WHERE source_mint=$1',[intent.sourceMint]);
  return launchSignature;
}
const listed = (signature,slot=200,err=null) => ({ signature,slot,err,confirmationStatus: 'finalized',blockTime: null,memo: null });
async function fixture({ count = 1, slot = 200, funding = false, ...rewardOptions } = {}) {
  const base = await launchFixture({ sourceMint: mint(counter++) }), f = await (funding ? fundingFixture : rewardFixture)({ fixture: base,slot,...rewardOptions }), launchSignature = await enroll(f);
  const rewards = [f];
  for (let i=1;i<count;i++) rewards.push(await rewardFixture({ fixture: base,slot: slot+i,...rewardOptions }));
  const chain = { history: [...rewards].reverse().map(r => listed(r.signature,r.tx.slot)).concat(listed(launchSignature,100)),
    transactions: new Map(rewards.map(r => [r.signature,r.tx])), readError: false, missing: false };
  const connection = { ...f.connection,
    getTransaction: async signature => chain.missing ? null : chain.transactions.get(signature) ?? null,
    getSignaturesForAddress: async (address,query,commitment) => {
      assert.equal(address.toBase58(),pump.feeSharingConfigPda(key(f.intent.sourceMint)).toBase58());
      assert.equal(commitment,'finalized'); assert.ok(query.minContextSlot >= 100);
      if (chain.readError) throw new Error('SECRET_RPC_SENTINEL');
      const start = query.before ? chain.history.findIndex(i => i.signature===query.before)+1 : 0;
      return chain.history.slice(start,start+query.limit);
    },
  };
  const indexer = createRewardIndexer({ pool: indexerPool,connection });
  const step = more => indexer.step({ sourceMint: f.intent.sourceMint,...more });
  return { ...f,launchSignature,rewards,chain,connection,indexer,step };
}
const totals = async f => (await owner.query('SELECT worker_received::text,rounding_dust FROM sol_rewards.coin_state WHERE source_mint=$1',[f.intent.sourceMint])).rows[0];
const cursor = async f => (await owner.query('SELECT * FROM sol_rewards.reward_cursors WHERE source_mint=$1',[f.intent.sourceMint])).rows[0];
async function finish(f, max = 100) {
  for (let i=0;i<max;i++) { const r = await f.step(); if (r.status==='caught_up') return r; assert.notEqual(r.status,'waiting',r.code); }
  throw new Error('FIXTURE_DID_NOT_FINISH');
}

test('permissionless payouts credit only their own source; treasury is separate and repeated history is idempotent', async () => {
  const a = await fixture({ donation: true,count: 2 }), b = await fixture({ amount: 18000n,treasury: 2000n });
  await Promise.all([finish(a),finish(b)]);
  assert.deepEqual(await totals(a),{ worker_received: '18000',rounding_dust: 0 });
  assert.deepEqual(await totals(b),{ worker_received: '18000',rounding_dust: 0 });
  const rows = (await reader.query('SELECT * FROM sol_rewards.public_distributions WHERE source_mint=$1',[a.intent.sourceMint])).rows;
  assert.equal(rows.length,2); assert.ok(rows.every(r => r.treasury_lamports==='1000' && r.worker_lamports==='9000'));
  assert.ok(rows.every(r => r.funding_provenance==='unverified' && r.spendable===false));
  assert.equal('eventDataBase64' in rows[0],false);
  // Simulate an operator-controlled archival replay. Production has no reset API.
  await owner.query('UPDATE sol_rewards.reward_cursors SET checkpoint_signature=$2,checkpoint_slot=100 WHERE source_mint=$1',[a.intent.sourceMint,a.launchSignature]);
  await finish(a); assert.equal((await totals(a)).worker_received,'18000');
  assert.equal((await owner.query('SELECT count(*)::int AS n FROM sol_rewards.receipts WHERE source_mint=$1',[a.intent.sourceMint])).rows[0].n,2);
  const audit = (await owner.query('SELECT * FROM sol_rewards.audit_events WHERE aggregate_id=$1 ORDER BY sequence',[`mainnet-beta:${a.intent.sourceMint}`])).rows;
  await verifyAuditPage(audit); assert.ok(audit.some(r => r.envelope.eventType==='receipt.duplicate'));
});

test('paginated history persists across restarts and credits nothing until the prior checkpoint is found', async () => {
  const f = await fixture({ count: 5 });
  assert.equal((await f.step({ pageSize: 2 })).status,'page_saved');
  assert.equal((await totals(f)).worker_received,'0'); const saved = await cursor(f);
  const next = createRewardIndexer({ pool: indexerPool,connection: f.connection });
  assert.equal((await next.step({ sourceMint: f.intent.sourceMint,pageSize: 2 })).status,'page_saved');
  assert.equal((await f.step({ pageSize: 2 })).status,'history_ready');
  assert.equal((await cursor(f)).scan_id,saved.scan_id); assert.equal((await totals(f)).worker_received,'0');
  await finish(f); assert.equal((await totals(f)).worker_received,'45000');
  assert.equal((await cursor(f)).checkpoint_signature,f.chain.history[0].signature);
});

test('same-slot ordering uses the signature boundary, not slot arithmetic', async () => {
  const f = await fixture({ slot: 100 }); await finish(f);
  assert.equal((await totals(f)).worker_received,'9000');
  assert.equal((await cursor(f)).checkpoint_slot,'100');
});

test('same-source concurrent workers are fenced; only one credit is committed', async () => {
  const f = await fixture();
  const scans = await Promise.all(Array.from({ length: 12 },() => f.step()));
  assert.ok(scans.some(r => r.status==='history_ready'));
  await Promise.all(Array.from({ length: 12 },() => f.step()));
  await finish(f); assert.equal((await totals(f)).worker_received,'9000');
});

test('missing archive boundary, duplicate pages and false finalized status cannot move a checkpoint', async () => {
  const f = await fixture({ count: 2 }), history = [...f.chain.history];
  f.chain.history = history.slice(0,-1);
  assert.equal((await f.step()).status,'page_saved');
  assert.equal((await f.step()).code,'HISTORY_GAP');
  assert.equal((await cursor(f)).checkpoint_signature,f.launchSignature); assert.equal((await totals(f)).worker_received,'0');
  f.chain.history = history; await finish(f); assert.equal((await totals(f)).worker_received,'18000');
  const g = await fixture(); g.chain.history.unshift(g.chain.history[0]);
  assert.equal((await g.step()).code,'HISTORY_GAP');
  const h = await fixture(); h.chain.history[0].confirmationStatus='confirmed';
  assert.equal((await h.step()).code,'HISTORY_GAP');
});

test('missing transaction and temporary RPC outage retain history and log bounded failures', async () => {
  const f = await fixture(); f.chain.readError = true;
  assert.equal((await f.step()).code,'READ_UNAVAILABLE'); f.chain.readError = false;
  await f.step(); f.chain.missing = true;
  assert.equal((await f.step()).code,'READ_UNAVAILABLE'); assert.equal((await totals(f)).worker_received,'0');
  assert.equal((await cursor(f)).checkpoint_signature,f.launchSignature);
  f.chain.missing = false; await finish(f); assert.equal((await totals(f)).worker_received,'9000');
  const logs = (await owner.query('SELECT envelope FROM sol_rewards.audit_events WHERE aggregate_id=$1',[`mainnet-beta:${f.intent.sourceMint}`])).rows;
  assert.ok(logs.some(r => r.envelope.observationCode==='READ_UNAVAILABLE')); assert.equal(JSON.stringify(logs).includes('SECRET_RPC_SENTINEL'),false);
  assert.ok(logs.some(r => r.envelope.verificationReason==='RPC_READ_FAILED' && r.envelope.retryClass==='retry_rpc'));
  assert.ok(logs.some(r => r.envelope.verificationReason==='FINALIZED_HISTORY_UNAVAILABLE' && r.envelope.retryClass==='retry_rpc'));
});

test('wrong cluster cannot persist a history page', async () => {
  const f=await fixture(); f.connection.getGenesisHash=async () => 'wrong-cluster';
  assert.equal((await f.step()).code,'VERIFICATION_FAILED');
  assert.equal((await cursor(f)).scan_id,null); assert.equal((await totals(f)).worker_received,'0');
  const logs=(await owner.query('SELECT envelope FROM sol_rewards.audit_events WHERE aggregate_id=$1',[`mainnet-beta:${f.intent.sourceMint}`])).rows;
  assert.ok(logs.some(r => r.envelope.verificationReason==='WRONG_CLUSTER' && r.envelope.retryClass==='review_state'));
});

test('failed chain transactions are recorded without a receipt and list/result disagreement halts', async () => {
  const f = await fixture(); f.tx.meta.err={ InstructionError: [1,'Custom'] }; f.chain.history[0].err=f.tx.meta.err;
  await finish(f); assert.equal((await totals(f)).worker_received,'0');
  const g = await fixture(); g.chain.history[0].err={ InstructionError: [1,'Custom'] }; await g.step();
  assert.equal((await g.step()).code,'VERIFICATION_FAILED'); assert.equal((await totals(g)).worker_received,'0');
});

for (const table of ['distribution_proofs','reward_history_results','ledger_entries','audit_events','outbox_messages']) test(`${table} write failure rolls back credits and cursor; replay recovers`, async () => {
  const f = await fixture(); await f.step(); const before = await cursor(f);
  await owner.query(`CREATE FUNCTION sol_rewards.fixture_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'FIXTURE_STORAGE_FAILURE'; END; $$;
    CREATE TRIGGER fixture_failure BEFORE INSERT ON sol_rewards.${table} FOR EACH ROW EXECUTE FUNCTION sol_rewards.fixture_failure()`);
  try { await assert.rejects(f.step(),/FIXTURE_STORAGE_FAILURE/); }
  finally { await owner.query(`DROP TRIGGER fixture_failure ON sol_rewards.${table}; DROP FUNCTION sol_rewards.fixture_failure()`); }
  assert.equal((await totals(f)).worker_received,'0'); assert.equal((await cursor(f)).revision,before.revision);
  await finish(f); assert.equal((await totals(f)).worker_received,'9000');
});

test('lost COMMIT response replays persisted identity without double credit', async () => {
  const f = await fixture(); await f.step(); let fired=false, settling=false;
  const failurePool = { query: indexerPool.query.bind(indexerPool),connect: async () => {
    const client = await indexerPool.connect();
    return { release: client.release.bind(client),query: async (sql,args) => {
      const result = await client.query(sql,args);
      if (sql.startsWith('INSERT INTO sol_rewards.reward_history_results')) settling=true;
      if (sql==='COMMIT' && settling && !fired) { fired=true; throw new Error('FIXTURE_COMMIT_RESPONSE_LOST'); }
      return result;
    } };
  } };
  await assert.rejects(createRewardIndexer({ pool: failurePool,connection: f.connection }).step({ sourceMint: f.intent.sourceMint }),/FIXTURE_COMMIT_RESPONSE_LOST/);
  assert.equal((await totals(f)).worker_received,'9000'); await finish(f);
  assert.equal((await totals(f)).worker_received,'9000');
});

test('initial checkpoint cannot persist when its audit write fails', async () => {
  const f=await fixture();
  await owner.query(`CREATE FUNCTION sol_rewards.fixture_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'FIXTURE_AUDIT_FAILURE'; END; $$;
    CREATE TRIGGER fixture_failure BEFORE INSERT ON sol_rewards.audit_events FOR EACH ROW EXECUTE FUNCTION sol_rewards.fixture_failure()`);
  try { await assert.rejects(f.step(),/FIXTURE_AUDIT_FAILURE/); }
  finally { await owner.query('DROP TRIGGER fixture_failure ON sol_rewards.audit_events; DROP FUNCTION sol_rewards.fixture_failure()'); }
  assert.equal(await cursor(f),undefined); await finish(f); assert.equal((await totals(f)).worker_received,'9000');
});

test('migration 004 forbids receipt credits without matching proof; indexer has no custody/history mutation permissions', async () => {
  const f = await fixture();
  await assert.rejects(createLedger({ pool: indexerPool,verifyReceipt: async fixture => fixture }).ingestReceipt(receipt(f.intent.sourceMint,f.intent.policyHash)),/DISTRIBUTION_PROOF_REQUIRED/);
  assert.equal((await totals(f)).worker_received,'0');
  for (const table of ['launch_approvals','mint_inventory','launch_signed_transactions']) await assert.rejects(indexerPool.query(`SELECT * FROM sol_rewards.${table}`),/permission denied/);
  await assert.rejects(indexerPool.query('UPDATE sol_rewards.coin_state SET lock_verified=true'),/permission denied/);
  await assert.rejects(indexerPool.query('DELETE FROM sol_rewards.distribution_proofs'),/permission denied/);
  await assert.rejects(reader.query('SELECT * FROM sol_rewards.reward_sources'),/permission denied/);
  await finish(f);
  await assert.rejects(owner.query('UPDATE sol_rewards.distribution_proofs SET worker_lamports=0'),/APPEND_ONLY/);
  await assert.rejects(owner.query('TRUNCATE sol_rewards.reward_history_results'),/APPEND_ONLY/);
});

test('new payouts arriving during pagination are collected on the next scan, with no gap', async () => {
  const f = await fixture({ count: 2 }); await f.step({ pageSize: 1 });
  const latest = await rewardFixture({ fixture: f,slot: 250 });
  f.chain.history.unshift(listed(latest.signature,250)); f.chain.transactions.set(latest.signature,latest.tx);
  await finish(f); assert.equal((await totals(f)).worker_received,'18000');
  await finish(f); assert.equal((await totals(f)).worker_received,'27000');
});

test('qualified allocations use only proven sweep fees and keep observed donations separate',async () => {
  const f=await fixture({ funding: true,curveFee: 10000n,donation: 50000n }); await finish(f);
  assert.equal((await totals(f)).worker_received,'54000');
  const { rows: [qualified] }=await reader.query('SELECT * FROM sol_rewards.public_funding WHERE source_mint=$1',[f.intent.sourceMint]);
  assert.equal(qualified.qualified_worker_lamports,'9000'); assert.equal(qualified.held_worker_lamports,'45000');
  assert.equal(qualified.qualified_official_lamports,'1500'); assert.equal(qualified.qualified_child_lamports,'7400'); assert.equal(qualified.qualified_operations_lamports,'100'); assert.equal(qualified.spendable,false);
  await owner.query('UPDATE sol_rewards.reward_cursors SET checkpoint_signature=$2,checkpoint_slot=100 WHERE source_mint=$1',[f.intent.sourceMint,f.launchSignature]);
  await finish(f);
  assert.equal((await owner.query('SELECT worker_qualified::text FROM sol_rewards.qualified_coin_state WHERE source_mint=$1',[f.intent.sourceMint])).rows[0].worker_qualified,'9000');
});

test('a held observation can gain a first certificate from complete evidence; an existing certificate cannot be replaced',async () => {
  const f=await fixture({ funding: true,graduated: true,poolFee: 10000n }),originalBalances=f.tx.meta.preBalances;
  f.tx.meta.preBalances=null; await finish(f);
  assert.equal((await reader.query('SELECT qualified_worker_lamports FROM sol_rewards.public_funding WHERE source_mint=$1',[f.intent.sourceMint])).rows[0].qualified_worker_lamports,'0');
  f.tx.meta.preBalances=originalBalances;
  const rewind=() => owner.query('UPDATE sol_rewards.reward_cursors SET checkpoint_signature=$2,checkpoint_slot=100 WHERE source_mint=$1',[f.intent.sourceMint,f.launchSignature]);
  await rewind(); await finish(f);
  assert.equal((await reader.query('SELECT qualified_worker_lamports FROM sol_rewards.public_funding WHERE source_mint=$1',[f.intent.sourceMint])).rows[0].qualified_worker_lamports,'18000');
  const keys=f.tx.transaction.message.getAccountKeys({ accountKeysFromLookups: f.tx.meta.loadedAddresses });
  const authority=pump.ammCreatorVaultPda(pump.feeSharingConfigPda(key(f.intent.sourceMint))).toBase58();
  const index=keys.keySegments().flat().findIndex(k => k.toBase58()===authority); f.tx.meta.preBalances[index]=100;
  await rewind(); await f.step(); await assert.rejects(f.step(),/FUNDING_CERTIFICATE_CONFLICT/);
  f.tx.meta.preBalances=null;
  await assert.rejects(f.step(),/FUNDING_CERTIFICATE_CONFLICT/);
  assert.equal((await owner.query('SELECT worker_qualified::text FROM sol_rewards.qualified_coin_state WHERE source_mint=$1',[f.intent.sourceMint])).rows[0].worker_qualified,'18000');
});

for (const table of ['funding_assessments','funding_certificates','qualified_coin_state','qualified_ledger_entries']) test(`${table} failure cannot leave a partially qualified receipt`,async () => {
  const f=await fixture({ funding: true }); await f.step(); const before=await cursor(f);
  await owner.query(`CREATE FUNCTION sol_rewards.fixture_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'FIXTURE_FUNDING_FAILURE'; END; $$;
    CREATE TRIGGER fixture_failure BEFORE INSERT ON sol_rewards.${table} FOR EACH ROW EXECUTE FUNCTION sol_rewards.fixture_failure()`);
  try { await assert.rejects(f.step(),/FIXTURE_FUNDING_FAILURE/); }
  finally { await owner.query(`DROP TRIGGER fixture_failure ON sol_rewards.${table}; DROP FUNCTION sol_rewards.fixture_failure()`); }
  assert.equal((await totals(f)).worker_received,'0'); assert.equal((await cursor(f)).revision,before.revision);
  assert.equal((await owner.query('SELECT count(*)::int AS n FROM sol_rewards.qualified_coin_state WHERE source_mint=$1',[f.intent.sourceMint])).rows[0].n,0);
  await finish(f);
  assert.equal((await owner.query('SELECT worker_qualified::text FROM sol_rewards.qualified_coin_state WHERE source_mint=$1',[f.intent.sourceMint])).rows[0].worker_qualified,'9000');
});

test('funding history is immutable and public readers cannot inspect private assessment payloads',async () => {
  const f=await fixture({ funding: true }); await finish(f);
  await assert.rejects(indexerPool.query('UPDATE sol_rewards.funding_certificates SET qualified_worker_lamports=0'),/permission denied/);
  await assert.rejects(owner.query('TRUNCATE sol_rewards.qualified_ledger_entries'),/APPEND_ONLY/);
  await assert.rejects(reader.query('SELECT * FROM sol_rewards.funding_assessments'),/permission denied/);
  const audit=(await owner.query('SELECT * FROM sol_rewards.audit_events WHERE aggregate_id=$1 ORDER BY sequence',[`mainnet-beta:${f.intent.sourceMint}`])).rows;
  await verifyAuditPage(audit); assert.ok(audit.some(r => r.envelope.eventType==='funding.qualified'));
});

const heldReceipt = async f => (await owner.query('SELECT receipt_id FROM sol_rewards.receipts WHERE source_mint=$1',[f.intent.sourceMint])).rows[0].receipt_id;
const reassess = (f, pool = reviewerPool) => createFundingReassessment({ pool,connection: f.connection });
const recoveryJob = async receiptId => (await owner.query('SELECT * FROM sol_rewards.funding_reassessment_jobs WHERE receipt_id=$1',[receiptId])).rows[0];
async function recoverable() {
  const f = await fixture({ funding: true,graduated: true,poolFee: 10000n }), balances = f.tx.meta.preBalances;
  f.tx.meta.preBalances = null; await finish(f); f.tx.meta.preBalances = balances;
  return { f,receiptId: await heldReceipt(f) };
}

test('held receipts acquire their first certificate through durable recovery without resetting history', async () => {
  const { f,receiptId } = await recoverable(), before = await cursor(f);
  assert.equal((await recoveryJob(receiptId)).state,'ready');
  assert.equal((await reassess(f).step({ receiptId })).status,'qualified');
  assert.deepEqual(await cursor(f),before);
  const row = (await reader.query('SELECT * FROM sol_rewards.public_funding WHERE source_mint=$1',[f.intent.sourceMint])).rows[0];
  assert.equal(row.qualified_worker_lamports,'18000'); assert.equal(row.qualified_official_lamports,'3000');
  assert.equal(row.qualified_child_lamports,'14800'); assert.equal(row.qualified_operations_lamports,'200'); assert.equal(row.spendable,false);
  assert.equal((await reassess(f).step({ receiptId })).status,'idle');
  await assert.rejects(reassess(f).request({ receiptId,requestId: crypto.randomUUID() }),/FUNDING_ALREADY_QUALIFIED/);
  assert.equal((await totals(f)).worker_received,'18000');
  const audit=(await owner.query('SELECT * FROM sol_rewards.audit_events WHERE aggregate_id=$1 ORDER BY sequence',[`mainnet-beta:${f.intent.sourceMint}`])).rows;
  await verifyAuditPage(audit); assert.ok(audit.some(r => r.envelope.assessmentOutcome==='qualified'));
});

test('still-held recovery records evidence; explicit requests are immutable and idempotent', async () => {
  const f=await fixture(); await finish(f); const receiptId=await heldReceipt(f), worker=reassess(f), requestId=crypto.randomUUID();
  assert.equal((await worker.step({ receiptId })).status,'held');
  assert.equal((await worker.request({ receiptId,requestId })).status,'queued');
  const queued=await recoveryJob(receiptId);
  assert.equal((await worker.request({ receiptId,requestId })).status,'duplicate');
  assert.deepEqual(await recoveryJob(receiptId),queued);
  assert.equal((await worker.step({ receiptId })).status,'held');
  assert.equal((await owner.query('SELECT count(*)::int AS n FROM sol_rewards.funding_reassessment_attempts WHERE receipt_id=$1',[receiptId])).rows[0].n,2);
  const other=await fixture(); await finish(other);
  await assert.rejects(reassess(other).request({ receiptId: await heldReceipt(other),requestId }),/REASSESSMENT_REQUEST_CONFLICT/);
  await assert.rejects(owner.query('TRUNCATE sol_rewards.funding_reassessment_attempts'),/APPEND_ONLY/);
});

test('concurrent rechecks cannot credit the same receipt twice', async () => {
  const { f,receiptId }=await recoverable();
  const results=await Promise.all(Array.from({ length: 12 },() => reassess(f).step({ receiptId })));
  assert.equal(results.filter(r => r.status==='qualified').length,1);
  assert.equal((await owner.query('SELECT count(*)::int AS n FROM sol_rewards.funding_certificates WHERE receipt_id=$1',[receiptId])).rows[0].n,1);
  assert.equal((await owner.query('SELECT count(*)::int AS n FROM sol_rewards.qualified_ledger_entries WHERE receipt_id=$1',[receiptId])).rows[0].n,3);
});

test('an expired lease fences a delayed worker after another worker recovers the receipt', async () => {
  const { f,receiptId }=await recoverable(); let arrived, release;
  const started=new Promise(resolve => { arrived=resolve; }), gate=new Promise(resolve => { release=resolve; });
  const slow=createFundingReassessment({ pool: reviewerPool,connection: { ...f.connection,getTransaction: async signature => { arrived(); await gate; return f.connection.getTransaction(signature); } } });
  const pending=slow.step({ receiptId }); await started;
  await assert.rejects(reassess(f).request({ receiptId,requestId: crypto.randomUUID() }),/REASSESSMENT_ALREADY_ACTIVE/);
  await owner.query("UPDATE sol_rewards.funding_reassessment_jobs SET lease_until=clock_timestamp()-interval '1 second' WHERE receipt_id=$1",[receiptId]);
  assert.equal((await reassess(f).step({ receiptId })).status,'qualified'); release();
  assert.equal((await pending).status,'stale');
  assert.equal((await recoveryJob(receiptId)).lease_epoch,'2');
});

test('missing RPC history retries with bounded backoff and stops after five attempts', async () => {
  const { f,receiptId }=await recoverable(); f.chain.missing=true;
  const worker=reassess(f);
  for (let attempt=1;attempt<=5;attempt++) {
    const result=await worker.step({ receiptId }); assert.equal(result.status,attempt<5 ? 'retry' : 'blocked');
    assert.equal((await worker.step({ receiptId })).status,'idle');
    await owner.query("UPDATE sol_rewards.funding_reassessment_jobs SET retry_after=clock_timestamp()-interval '1 second' WHERE receipt_id=$1",[receiptId]);
  }
  assert.equal((await recoveryJob(receiptId)).attempt_count,5);
  f.chain.missing=false; await worker.request({ receiptId,requestId: crypto.randomUUID() });
  assert.equal((await worker.step({ receiptId })).status,'qualified');
});

test('provider exceptions are retryable bounded diagnostics; expired fifth claims stop without another RPC', async () => {
  const { f,receiptId }=await recoverable(); let calls=0;
  const worker=createFundingReassessment({ pool: reviewerPool,connection: { ...f.connection,getTransaction: async () => { calls++; throw new Error('https://rpc.invalid/?token=SECRET_RECOVERY'); } } });
  assert.equal((await worker.step({ receiptId })).status,'retry'); assert.equal(calls,1);
  await owner.query("UPDATE sol_rewards.funding_reassessment_jobs SET state='leased',attempt_count=5,lease_epoch=5,lease_until=clock_timestamp()-interval '1 second' WHERE receipt_id=$1",[receiptId]);
  assert.equal((await worker.step({ receiptId })).status,'blocked'); assert.equal(calls,1);
  const rows=(await owner.query('SELECT envelope FROM sol_rewards.audit_events WHERE aggregate_id=$1',[`mainnet-beta:${f.intent.sourceMint}`])).rows;
  assert.ok(rows.some(r => r.envelope.verificationReason==='RPC_READ_FAILED'));
  assert.ok(rows.some(r => r.envelope.verificationReason==='REASSESSMENT_RETRY_LIMIT'));
  assert.equal(JSON.stringify(rows).includes('SECRET_RECOVERY'),false);
});

test('an independently issued certificate completes a queued recheck without overwriting positive evidence', async () => {
  const { f,receiptId }=await recoverable();
  // A regular archival replay may race a queued reassessment. Its positive
  // certificate wins; the recovery worker may only acknowledge that identity.
  await owner.query('UPDATE sol_rewards.reward_cursors SET checkpoint_signature=$2,checkpoint_slot=100 WHERE source_mint=$1',[f.intent.sourceMint,f.launchSignature]);
  await finish(f);
  const before=(await owner.query('SELECT * FROM sol_rewards.funding_certificates WHERE receipt_id=$1',[receiptId])).rows[0];
  f.connection.getTransaction=async () => assert.fail('An existing positive certificate must not be reassessed');
  assert.equal((await reassess(f).step({ receiptId })).status,'already_qualified');
  assert.deepEqual((await owner.query('SELECT * FROM sol_rewards.funding_certificates WHERE receipt_id=$1',[receiptId])).rows[0],before);
});

test('a queue insertion failure rolls back held receipt, assessment, audit and indexing progress', async () => {
  const f=await fixture(); await f.step(); const before=await cursor(f);
  await owner.query(`CREATE FUNCTION sol_rewards.fixture_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'FIXTURE_QUEUE_FAILURE'; END; $$;
    CREATE TRIGGER fixture_failure BEFORE INSERT ON sol_rewards.funding_reassessment_jobs FOR EACH ROW EXECUTE FUNCTION sol_rewards.fixture_failure()`);
  try { await assert.rejects(f.step(),/FIXTURE_QUEUE_FAILURE/); }
  finally { await owner.query('DROP TRIGGER fixture_failure ON sol_rewards.funding_reassessment_jobs; DROP FUNCTION sol_rewards.fixture_failure()'); }
  assert.equal((await totals(f)).worker_received,'0'); assert.deepEqual(await cursor(f),before);
  await finish(f); assert.equal((await recoveryJob(await heldReceipt(f))).state,'ready');
});

test('changed deployment and conflicting payout evidence block reassessment without qualification', async () => {
  for (const scenario of ['deployment','payout']) {
    const { f,receiptId }=await recoverable();
    if (scenario==='deployment') f.snapshot.accounts[1].data[63]^=1;
    else {
      // This changes authenticated runtime metadata while retaining the signed
      // outer message; it must disagree with the immutable original proof.
      const event=f.tx.meta.innerInstructions.at(-1).instructions.at(-1),bytes=bs58.decode(event.data);
      bytes[16]^=1; event.data=bs58.encode(bytes);
    }
    assert.equal((await reassess(f).step({ receiptId })).status,'blocked');
    assert.equal((await owner.query('SELECT count(*)::int AS n FROM sol_rewards.funding_certificates WHERE receipt_id=$1',[receiptId])).rows[0].n,0);
  }
});

test('failed result persistence rolls back qualification; expired-lease replay completes once', async () => {
  const { f,receiptId }=await recoverable();
  await owner.query(`CREATE FUNCTION sol_rewards.fixture_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'FIXTURE_RECOVERY_FAILURE'; END; $$;
    CREATE TRIGGER fixture_failure BEFORE INSERT ON sol_rewards.funding_reassessment_attempts FOR EACH ROW EXECUTE FUNCTION sol_rewards.fixture_failure()`);
  try { await assert.rejects(reassess(f).step({ receiptId }),/FIXTURE_RECOVERY_FAILURE/); }
  finally { await owner.query('DROP TRIGGER fixture_failure ON sol_rewards.funding_reassessment_attempts; DROP FUNCTION sol_rewards.fixture_failure()'); }
  assert.equal((await owner.query('SELECT count(*)::int AS n FROM sol_rewards.funding_certificates WHERE receipt_id=$1',[receiptId])).rows[0].n,0);
  await owner.query("UPDATE sol_rewards.funding_reassessment_jobs SET lease_until=clock_timestamp()-interval '1 second' WHERE receipt_id=$1",[receiptId]);
  assert.equal((await reassess(f).step({ receiptId })).status,'qualified');
});

test('lost reassessment COMMIT response does not qualify twice or advance an indexing cursor', async () => {
  const { f,receiptId }=await recoverable(), before=await cursor(f); let settling=false,fired=false;
  const pool={ query: reviewerPool.query.bind(reviewerPool),connect: async () => {
    const client=await reviewerPool.connect(); return { release: client.release.bind(client),query: async (sql,args) => {
      const result=await client.query(sql,args);
      if (sql.startsWith('INSERT INTO sol_rewards.funding_reassessment_attempts')) settling=true;
      if (sql==='COMMIT' && settling && !fired) { fired=true; throw new Error('FIXTURE_RECOVERY_COMMIT_LOST'); }
      return result;
    } };
  } };
  await assert.rejects(reassess(f,pool).step({ receiptId }),/FIXTURE_RECOVERY_COMMIT_LOST/);
  assert.equal((await reassess(f).step({ receiptId })).status,'idle'); assert.deepEqual(await cursor(f),before);
  assert.equal((await owner.query('SELECT count(*)::int AS n FROM sol_rewards.funding_certificates WHERE receipt_id=$1',[receiptId])).rows[0].n,1);
});

test('reassessment role cannot write receipt/history or read custody; readers see only a bounded projection', async () => {
  for (const sql of ['SELECT * FROM sol_rewards.mint_inventory','SELECT * FROM sol_rewards.launch_signed_transactions','SELECT * FROM sol_rewards.launch_approvals',
    'UPDATE sol_rewards.reward_cursors SET revision=revision+1','UPDATE sol_rewards.receipts SET amount_lamports=0']) {
    await assert.rejects(reviewerPool.query(sql),/permission denied/);
  }
  await assert.rejects(reader.query('SELECT * FROM sol_rewards.funding_reassessment_attempts'),/permission denied/);
  assert.ok((await reader.query('SELECT * FROM sol_rewards.public_funding_reassessment LIMIT 1')).rowCount);
});

test('bounded backfill discovers pre-migration held receipts and concurrent batches do not duplicate jobs', async () => {
  const items=[];
  for (let i=0;i<4;i++) { const f=await fixture(); await finish(f); items.push({ f,receiptId: await heldReceipt(f) }); }
  // Simulate these receipts existing before migration 006 created the queue.
  await owner.query('DELETE FROM sol_rewards.funding_reassessment_jobs WHERE receipt_id=ANY($1::uuid[])',[items.map(i => i.receiptId)]);
  const worker=reassess(items[0].f);
  assert.equal((await worker.backfill({ limit: 2 })).queued,2);
  const concurrent=await Promise.all([worker.backfill({ limit: 2 }),worker.backfill({ limit: 2 })]);
  assert.equal(concurrent.reduce((n,r) => n+r.queued,0),2);
  assert.equal((await worker.backfill()).queued,0);
  await assert.rejects(worker.backfill({ limit: 1001 }),/INVALID_PAGE_SIZE/);
  assert.equal((await owner.query('SELECT count(*)::int AS n FROM sol_rewards.funding_reassessment_jobs WHERE receipt_id=ANY($1::uuid[])',[items.map(i => i.receiptId)])).rows[0].n,4);
});

test('200 source coins share a worker without sharing credits or history positions', async () => {
  const sources=[];
  // Inventory allocation is serialized during fixture setup; runtime indexing
  // below runs independent source jobs concurrently over real PostgreSQL pools.
  for (let i=1;i<=200;i++) sources.push(await fixture({ amount: BigInt(i)*90n,treasury: BigInt(i)*10n }));
  for (let offset=0;offset<sources.length;offset+=8) await Promise.all(sources.slice(offset,offset+8).map(f => finish(f)));
  for (let i=0;i<sources.length;i++) {
    assert.equal((await totals(sources[i])).worker_received,(BigInt(i+1)*90n).toString());
    assert.equal((await cursor(sources[i])).checkpoint_signature,sources[i].signature);
  }
});
