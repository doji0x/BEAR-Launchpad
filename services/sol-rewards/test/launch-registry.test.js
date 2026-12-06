import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createPrivateKey, sign } from 'node:crypto';
import pg from 'pg';
import bs58 from 'bs58';
import { createLaunchRegistry } from '../src/launch-registry.js';
import { createLedger } from '../src/ledger.js';
import { assertProgramSnapshot } from '../src/program-pins.js';
import { pump } from '../src/pump-adapter.js';
import { launchFixture, fixtureTable, lookupInfo, programFixtures, web3, key, blockhash } from './launch-fixtures.js';
import { mint, receipt } from './fixtures.js';
import { MAINNET_GENESIS } from '../src/launch.js';
import { canonicalJson, sha256 } from '../../../base44/shared/solRewards/primitives.js';
import { validateLaunchIntent, walletIntentMessage } from '../../../base44/shared/solRewards/launchIntent.js';
import { verifyAuditPage } from '../src/journal.js';
let admin, owner, writer, verifier, reader, counter = 1000;
before(async () => {
  assert.ok(process.env.BULLPAD_TEST_DATABASE_CONFIG, 'Use npm test for a disposable PostgreSQL instance.');
  const config = JSON.parse(process.env.BULLPAD_TEST_DATABASE_CONFIG); assert.equal(config.host, '127.0.0.1');
  admin = new pg.Pool(config);
  await admin.query('CREATE DATABASE bullpad_launch_tests');
  const local = { ...config, database: 'bullpad_launch_tests' };
  owner = new pg.Pool(local);
  for (const file of ['001_foundation.sql','002_launch_evidence.sql']) await owner.query(await readFile(new URL(`../migrations/${file}`, import.meta.url), 'utf8'));
  for (const role of ['sol_rewards_writer','sol_rewards_reader','sol_rewards_launch_verifier']) {
    if (!(await admin.query('SELECT 1 FROM pg_roles WHERE rolname=$1', [role])).rowCount) await admin.query(`CREATE ROLE ${role} NOLOGIN`);
  }
  for (const file of ['worker-grants.sql','launch-grants.sql']) await owner.query(await readFile(new URL(`../migrations/${file}`, import.meta.url), 'utf8'));
  writer = new pg.Pool({ ...local, options: '-c role=sol_rewards_writer' });
  verifier = new pg.Pool({ ...local, options: '-c role=sol_rewards_launch_verifier' });
  reader = new pg.Pool({ ...local, options: '-c role=sol_rewards_reader' });
});
after(async () => { await Promise.all([writer?.end(), verifier?.end(), reader?.end(), owner?.end()]); if (admin) { await admin.query('DROP DATABASE bullpad_launch_tests'); await admin.end(); } });

async function fixture() {
  const wallet = web3.Keypair.generate(), f = await launchFixture({ sourceMint: mint(counter++), walletAddress: wallet.publicKey.toBase58() });
  const table = await fixtureTable(f), programs = await programFixtures();
  const connection = { getGenesisHash: async () => MAINNET_GENESIS, getBlockHeight: async () => 99,
    getLatestBlockhashAndContext: async () => ({ context: { slot: 90 }, value: { blockhash, lastValidBlockHeight: 500 } }),
    getMultipleAccountsInfoAndContext: async keys => ({ context: { slot: 100 }, value: keys.length === 11 ? [...programs.accounts, null,null,null,null,null] : [lookupInfo(table)] }),
    simulateTransaction: async () => ({ context: { slot: 101 }, value: { err: null, unitsConsumed: 250000 } }), getTransaction: async () => null };
  const ledger = createLedger({ pool: writer, verifyReceipt: async value => value });
  await ledger.registerPendingCoin({ sourceMint: f.intent.sourceMint, policy: f.policy });
  const args = { pool: verifier, connection, programPins: programs.pins, lookupAddresses: [table.key.toBase58()] };
  // Explicit synthetic proof for persistence tests only, not on-chain evidence.
  const fakeVerifier = async ({ intent, signature, messageHash }) => {
    const proof = { sourceMint: intent.sourceMint, policyHash: intent.policyHash, intentHash: (await validateLaunchIntent(intent, f.policy)).intentHash,
      requestId: intent.requestId, signature, messageHash, finalizedSlot: '102', sharingConfig: pump.feeSharingConfigPda(key(intent.sourceMint)).toBase58(), observedSlot: '103',
      deploymentHash: await assertProgramSnapshot(programs.pins, programs.accounts), stateHash: 'b'.repeat(64), graduated: false, sdkVersion: '4.1.0' };
    return { ...proof, evidenceHash: await sha256(canonicalJson(proof)) };
  };
  const registry = createLaunchRegistry({ ...args, verifyLaunch: fakeVerifier });
  const now = Date.now(), challenge = { challengeId: crypto.randomUUID(), actorRef: 'a'.repeat(64), issuedAt: now - 1000, expiresAt: now + 299000 };
  const message = await walletIntentMessage(f.intent, f.policy, challenge);
  const privateKey = createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.from(wallet.secretKey.slice(0,32))]), format: 'der', type: 'pkcs8' });
  const auth = { ...f, challenge, actorRef: challenge.actorRef, signatureBytes: sign(null, Buffer.from(message), privateKey) };
  return { ...f, registry, args, auth, ledger, signature: bs58.encode(crypto.getRandomValues(new Uint8Array(64))), fakeVerifier };
}
const lockFlag = async f => (await owner.query('SELECT lock_verified FROM sol_rewards.coin_state WHERE source_mint=$1', [f.intent.sourceMint])).rows[0].lock_verified;

test('approved message and audit commit before return; same nonce returns exact message; expired approval cannot reprepare', async () => {
  const f = await fixture(), results = await Promise.all(Array.from({ length: 5 }, () => f.registry.prepare(f.auth)));
  assert.equal(new Set(results.map(r => r.messageHash)).size, 1);
  assert.ok(results.every(r => r.activationEnabled === false)); assert.equal(await lockFlag(f), false);
  const rows = await owner.query('SELECT * FROM sol_rewards.launch_approvals WHERE source_mint=$1', [f.intent.sourceMint]); assert.equal(rows.rowCount, 1);
  await assert.rejects(f.registry.prepare({ ...f.auth, actorRef: 'b'.repeat(64) }), /CHALLENGE_EXPIRED_OR_WRONG_ACTOR/);
  f.args.connection.getBlockHeight = async () => 501;
  await assert.rejects(f.registry.prepare(f.auth), /LAUNCH_APPROVAL_EXPIRED/);
  assert.equal((await owner.query("SELECT count(*)::text AS count FROM sol_rewards.audit_events WHERE envelope->>'eventType'='launch.approved' AND envelope->>'sourceMint'=$1", [f.intent.sourceMint])).rows[0].count, '1');
});

test('real default verifier rejects missing finalized history and records bounded rejection without readiness', async () => {
  const f = await fixture(); await f.registry.prepare(f.auth);
  await assert.rejects(createLaunchRegistry(f.args).verifyAndRegister({ requestId: f.intent.requestId, signature: f.signature }), /LAUNCH_NOT_FINALIZED/);
  assert.equal(await lockFlag(f), false);
  const { rows: [event] } = await owner.query("SELECT envelope FROM sol_rewards.audit_events WHERE envelope->>'sourceMint'=$1 AND envelope->>'eventType'='reward_lock.rejected'", [f.intent.sourceMint]);
  assert.equal(event.envelope.reasonCode, 'LOCK_NOT_VERIFIED'); assert.equal(event.envelope.severity, 'WARN');
  assert.equal(JSON.stringify(event).includes('https:'), false);
});

test('concurrent synthetic verified evidence registers once and atomically unlocks receipt ingestion', async () => {
  const f = await fixture(); await f.registry.prepare(f.auth);
  await assert.rejects(f.ledger.ingestReceipt(receipt(f.intent.sourceMint, f.intent.policyHash)), /REWARD_LOCK_UNVERIFIED/);
  const results = await Promise.all(Array.from({ length: 10 }, () => f.registry.verifyAndRegister({ requestId: f.intent.requestId, signature: f.signature })));
  assert.equal(results.filter(r => !r.duplicate).length, 1); assert.equal(new Set(results.map(r => r.proofId)).size, 1); assert.equal(await lockFlag(f), true);
  assert.equal((await f.ledger.ingestReceipt(receipt(f.intent.sourceMint, f.intent.policyHash))).duplicate, false);
  const { rows } = await owner.query('SELECT * FROM sol_rewards.audit_events WHERE aggregate_id=$1 ORDER BY sequence', [`mainnet-beta:${f.intent.sourceMint}`]);
  await verifyAuditPage(rows);
  assert.equal(rows.filter(r => r.envelope.eventType === 'reward_lock.verified').length, 1);
  const publicRows = await reader.query('SELECT * FROM sol_rewards.public_launch_locks WHERE source_mint=$1', [f.intent.sourceMint]); assert.equal(publicRows.rowCount, 1);
  assert.equal('actor_ref' in publicRows.rows[0], false);
});

for (const table of ['launch_approvals','audit_events','outbox_messages']) {
  test(`approval ${table} write failure returns no approved transaction and rolls back`, async () => {
    const f = await fixture();
    await owner.query(`CREATE FUNCTION sol_rewards.inject_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'FIXTURE_STORAGE_FAILURE'; END; $$; CREATE TRIGGER fixture_failure BEFORE INSERT ON sol_rewards.${table} FOR EACH ROW EXECUTE FUNCTION sol_rewards.inject_failure()`);
    try { await assert.rejects(f.registry.prepare(f.auth), /FIXTURE_STORAGE_FAILURE/); }
    finally { await owner.query(`DROP TRIGGER fixture_failure ON sol_rewards.${table}; DROP FUNCTION sol_rewards.inject_failure()`); }
    assert.equal((await owner.query('SELECT 1 FROM sol_rewards.launch_approvals WHERE source_mint=$1', [f.intent.sourceMint])).rowCount, 0);
    assert.equal(await lockFlag(f), false); await f.registry.prepare(f.auth);
  });
}

for (const table of ['launch_lock_proofs','audit_events','outbox_messages']) {
  test(`lock ${table} write failure rolls back proof and readiness; exact replay recovers`, async () => {
    const f = await fixture(); await f.registry.prepare(f.auth);
    await owner.query(`CREATE FUNCTION sol_rewards.inject_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'FIXTURE_STORAGE_FAILURE'; END; $$; CREATE TRIGGER fixture_failure BEFORE INSERT ON sol_rewards.${table} FOR EACH ROW EXECUTE FUNCTION sol_rewards.inject_failure()`);
    try { await assert.rejects(f.registry.verifyAndRegister({ requestId: f.intent.requestId, signature: f.signature }), /FIXTURE_STORAGE_FAILURE/); }
    finally { await owner.query(`DROP TRIGGER fixture_failure ON sol_rewards.${table}; DROP FUNCTION sol_rewards.inject_failure()`); }
    assert.equal(await lockFlag(f), false); assert.equal((await owner.query('SELECT 1 FROM sol_rewards.launch_lock_proofs WHERE source_mint=$1', [f.intent.sourceMint])).rowCount, 0);
    await f.registry.verifyAndRegister({ requestId: f.intent.requestId, signature: f.signature }); assert.equal(await lockFlag(f), true);
  });
}

test('roles cannot forge readiness or alter history; mismatched evidence cannot activate another coin', async () => {
  const f = await fixture(); await f.registry.prepare(f.auth);
  await assert.rejects(writer.query('UPDATE sol_rewards.coin_state SET lock_verified=true WHERE source_mint=$1', [f.intent.sourceMint]), /permission denied/);
  await assert.rejects(verifier.query('UPDATE sol_rewards.coin_state SET lock_verified=true WHERE source_mint=$1', [f.intent.sourceMint]), /REWARD_LOCK_PROOF_REQUIRED/);
  await assert.rejects(reader.query('SELECT * FROM sol_rewards.launch_approvals'), /permission denied/);
  await assert.rejects(owner.query('DELETE FROM sol_rewards.launch_approvals WHERE source_mint=$1', [f.intent.sourceMint]), /APPEND_ONLY/);
  const bad = createLaunchRegistry({ ...f.args, verifyLaunch: async args => ({ ...await f.fakeVerifier(args), policyHash: 'c'.repeat(64) }) });
  await assert.rejects(bad.verifyAndRegister({ requestId: f.intent.requestId, signature: f.signature }), /LOCK_PROOF_APPROVAL_MISMATCH/);
  assert.equal(await lockFlag(f), false);
});
