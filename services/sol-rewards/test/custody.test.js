import test, { before,after } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createPrivateKey,sign } from 'node:crypto';
import pg from 'pg';
import bs58 from 'bs58';
import { createInventoryRegistrar,createMintReservations } from '../src/mint-inventory.js';
import { createRestrictedMintSigner,decodeLaunchTransaction } from '../src/mint-signer.js';
import { createLaunchDelivery } from '../src/launch-delivery.js';
import { createLaunchRegistry } from '../src/launch-registry.js';
import { verifyAuditPage } from '../src/journal.js';
import { verifyTransactionSignatures,MAINNET_GENESIS } from '../src/launch.js';
import { validatePolicy } from '../../../base44/shared/solRewards/policy.js';
import { createLaunchGateway,createLaunchGatewayServer } from '../src/launch-gateway.js';
import { walletIntentMessage } from '../../../base44/shared/solRewards/launchIntent.js';
import { publicFailure } from '../../../base44/shared/solRewards/audit.js';
import { createSolLaunchClient,solLamports } from '../../../src/lib/solRewardsLaunchClient.js';
import { pump } from '../src/pump-adapter.js';
import { launchFixture,fixtureTable,lookupInfo,lockSnapshot,web3,spl,BN,blockhash } from './launch-fixtures.js';
import { completePolicy,mint,publicKey } from './fixtures.js';
import { testVault,PUBLIC_BULL_TEST_MINT } from './custody-fixtures.js';

const roles = ['sol_rewards_inventory','sol_rewards_reserver','sol_rewards_mint_signer','sol_rewards_launch_sender','sol_rewards_launch_verifier','sol_rewards_reader','sol_rewards_writer'];
let admin,config,databaseCounter = 0;
before(async () => {
  assert.ok(process.env.BULLPAD_TEST_DATABASE_CONFIG,'Use npm test for a disposable PostgreSQL instance.');
  config = JSON.parse(process.env.BULLPAD_TEST_DATABASE_CONFIG); assert.equal(config.host,'127.0.0.1');
  admin = new pg.Pool(config);
  for (const role of roles) if (!(await admin.query('SELECT 1 FROM pg_roles WHERE rolname=$1',[role])).rowCount) await admin.query(`CREATE ROLE ${role} NOLOGIN`);
});
after(async () => admin?.end());

async function database(t) {
  const name = `bullpad_custody_${databaseCounter++}`;
  await admin.query(`CREATE DATABASE ${name}`);
  const options = { ...config,database: name },owner = new pg.Pool(options),pools = { owner };
  for (const file of ['001_foundation.sql','002_launch_evidence.sql','003_mint_custody.sql','012_launch_gateway.sql','worker-grants.sql','launch-grants.sql','custody-grants.sql','gateway-grants.sql']) {
    await owner.query(await readFile(new URL(`../migrations/${file}`,import.meta.url),'utf8'));
  }
  for (const role of roles) pools[role.replace('sol_rewards_','')] = new pg.Pool({ ...options,options: `-c role=${role}` });
  t.after(async () => { await Promise.all(Object.values(pools).map(pool => pool.end())); await admin.query(`DROP DATABASE ${name}`); });
  return pools;
}
const hashActor = i => String(i).padStart(64,'a');
const descriptor = i => ({ sourceMint: mint(i),keyHandle: crypto.randomUUID(),envelopeHash: 'a'.repeat(64) });
const failurePool = (pool,match,{ afterQuery = false,occurrence = 1 } = {}) => {
  let matches = 0;
  return { query: pool.query.bind(pool),connect: async () => {
    const client = await pool.connect();
    return { release: client.release.bind(client),query: async (sql,params) => {
      const fail = match.test(sql) && ++matches === occurrence;
      if (fail && !afterQuery) throw new Error('PRIVATE_FAILURE_SENTINEL');
      const result = await client.query(sql,params);
      if (fail) throw new Error('PRIVATE_FAILURE_SENTINEL');
      return result;
    } };
  } };
};

async function fixture(t,{ prepare = true, official = false } = {}) {
  const pools = await database(t),vault = await testVault(); t.after(() => vault.provider.destroy());
  await createInventoryRegistrar({ pool: pools.inventory })(vault.descriptor);
  const wallet = web3.Keypair.generate(),f = await launchFixture({ sourceMint: PUBLIC_BULL_TEST_MINT,walletAddress: wallet.publicKey.toBase58() });
  const deploymentId = crypto.randomUUID();
  if (official) { f.policy.officialMint = PUBLIC_BULL_TEST_MINT; f.intent.policyHash = (await validatePolicy(f.policy)).policyHash; }
  const policyTemplate = { ...f.policy,officialMint: null };
  const table = await fixtureTable(f),snapshot = await lockSnapshot(f);
  const chain = { height: 99,status: null,sent: [],occupied: false,changedProgram: false,wire: null,sendError: false,failSimulation: false,wrongGenesis: false };
  const connection = {
    getGenesisHash: async () => chain.wrongGenesis ? 'wrong' : MAINNET_GENESIS,
    getBlockHeight: async () => chain.height,
    getLatestBlockhashAndContext: async () => ({ context: { slot: 90 },value: { blockhash,lastValidBlockHeight: 500 } }),
    getMultipleAccountsInfoAndContext: async keys => {
      const accounts = snapshot.accounts.map(info => ({ ...info,data: Buffer.from(info.data) }));
      if (chain.changedProgram) accounts[1].data[50] ^= 1;
      if (keys.length === 11) return { context: { slot: 120 },value: [...accounts,null,chain.occupied ? snapshot.state[0] : null,null,null,null] };
      if (keys.length === 10) return { context: { slot: 120 },value: [...(chain.status?.confirmationStatus === 'finalized' && chain.status.err === null ? snapshot.state : [chain.occupied ? snapshot.state[0] : null,null,null,null]),...accounts] };
      assert.equal(keys.length,1); return { context: { slot: 120 },value: [lookupInfo(table)] };
    },
    isBlockhashValid: async () => ({ context: { slot: 120 },value: chain.height <= 500 }),
    simulateTransaction: async () => ({ context: { slot: 120 },value: { err: chain.failSimulation ? { InstructionError: [0,'Custom'] } : null,unitsConsumed: 250000 } }),
    getSignatureStatuses: async (_signatures,options) => {
      assert.equal(options.searchTransactionHistory,true); return { context: { slot: 120 },value: [chain.status] };
    },
    sendRawTransaction: async (bytes,options) => {
      assert.equal(options.skipPreflight,false); assert.equal(options.maxRetries,0);
      chain.sent.push(Buffer.from(bytes)); chain.wire = decodeLaunchTransaction(bytes.toString('base64'));
      if (chain.sendHook) await chain.sendHook();
      if (chain.sendError) throw new Error('SECRET_RPC_CREDENTIAL_SENTINEL');
      return bs58.encode(chain.wire.signatures[0]);
    },
    getTransaction: async signature => {
      if (!chain.wire || chain.status?.confirmationStatus !== 'finalized') return null;
      assert.equal(bs58.encode(chain.wire.signatures[0]),signature);
      return { version: 0,slot: 110,transaction: { message: chain.wire.message,signatures: chain.wire.signatures.map(s => bs58.encode(s)) },
        meta: { err: chain.status.err,loadedAddresses: chain.wire.message.resolveAddressTableLookups([table]) } };
    },
  };
  const registry = createLaunchRegistry({ pool: pools.launch_verifier,connection,programPins: snapshot.pins,lookupAddresses: [table.key.toBase58()] });
  const reservations = createMintReservations({ pool: pools.reserver,registry });
  const actorRef = 'a'.repeat(64),reserved = official
    ? await reservations.reserveForDeployment({ requestId: f.intent.requestId,actorRef,walletAddress: f.intent.walletAddress,policyTemplate,deploymentId,official: true })
    : await reservations.reserve({ requestId: f.intent.requestId,actorRef,walletAddress: f.intent.walletAddress,policy: f.policy });
  const now = Date.now(),challenge = { challengeId: crypto.randomUUID(),actorRef,issuedAt: now-1000,expiresAt: now+299000 };
  const authorizationKey = createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420','hex'),wallet.secretKey.subarray(0,32)]),format: 'der',type: 'pkcs8' });
  const args = { ...f,actorRef,challenge,signatureBytes: sign(null,Buffer.from(await walletIntentMessage(f.intent,f.policy,challenge)),authorizationKey) };
  let prepared,walletTransactionBase64;
  if (prepare) {
    prepared = await reservations.prepare(args); prepared.transaction.sign([wallet]);
    walletTransactionBase64 = Buffer.from(prepared.transaction.serialize()).toString('base64');
  }
  const signArgs = { requestId: f.intent.requestId,actorRef,walletTransactionBase64 };
  const signer = createRestrictedMintSigner({ pool: pools.mint_signer,connection,vaultReader: vault.reader });
  const delivery = options => createLaunchDelivery({ pool: pools.launch_sender,connection,registry,retrySeconds: 0,...options });
  const saved = async () => (await pools.owner.query('SELECT * FROM sol_rewards.launch_signed_transactions WHERE request_id=$1',[f.intent.requestId])).rows[0];
  const state = async () => (await pools.owner.query('SELECT phase FROM sol_rewards.mint_lifecycle WHERE source_mint=$1',[f.intent.sourceMint])).rows[0].phase;
  return { ...f,deploymentId,policyTemplate,pools,vault,wallet,table,chain,connection,registry,reservations,args,signArgs,signer,delivery,saved,state,reserved,prepared };
}

test('500 simultaneous reservations are unique; replay is stable and empty inventory never falls back', async t => {
  const pools = await database(t),register = createInventoryRegistrar({ pool: pools.inventory }),reserve = createMintReservations({ pool: pools.reserver });
  await Promise.all(Array.from({ length: 500 },(_,i) => register(descriptor(i))));
  const requests = Array.from({ length: 500 },(_,i) => ({ requestId: crypto.randomUUID(),actorRef: hashActor(i),walletAddress: publicKey(`wallet${i}`),policy: completePolicy() }));
  const results = await Promise.all(requests.map(args => reserve.reserve(args)));
  assert.equal(new Set(results.map(r => r.sourceMint)).size,500);
  assert.ok(results.every(r => r.sourceMint.endsWith('BULL') && !('keyHandle' in r)));
  assert.equal((await reserve.reserve(requests[0])).sourceMint,results[0].sourceMint);
  await assert.rejects(reserve.reserve({ ...requests[0],actorRef: hashActor(9999) }),/MINT_RESERVATION_CONFLICT/);
  await assert.rejects(reserve.reserve({ ...requests[0],requestId: crypto.randomUUID(),actorRef: hashActor(9999) }),/BULL_INVENTORY_EMPTY/);
  assert.equal((await pools.owner.query('SELECT count(*)::int AS n FROM sol_rewards.mint_reservations')).rows[0].n,500);
});

test('actor quotas are serialized; quarantine and expiry never recycle a disclosed mint', async t => {
  const f = await fixture(t,{ prepare: false });
  await createInventoryRegistrar({ pool: f.pools.inventory })(descriptor(900));
  const options = { actorRef: f.args.actorRef,walletAddress: f.intent.walletAddress,policy: f.policy };
  const races = await Promise.allSettled(Array.from({ length: 6 },() => f.reservations.reserve({ ...options,requestId: crypto.randomUUID() })));
  assert.equal(races.filter(r => r.status === 'fulfilled').length,1);
  assert.ok(races.filter(r => r.status === 'rejected').every(r => /MINT_RESERVATION_LIMIT/.test(r.reason.message)));
  await f.reservations.quarantine({ requestId: f.intent.requestId,actorRef: f.args.actorRef,reasonCode: 'MINT_UNUSABLE' });
  await assert.rejects(f.reservations.prepare(f.args),/MINT_RESERVATION_MISMATCH/);
  await assert.rejects(f.pools.owner.query("UPDATE sol_rewards.mint_lifecycle SET phase='available' WHERE source_mint=$1",[f.intent.sourceMint]),/INVALID_MINT_PHASE_TRANSITION/);
  assert.equal((await f.reservations.reserve({ ...options,requestId: f.intent.requestId })).phase,'quarantined');
  await assert.rejects(f.reservations.retireUnsent({ requestId: f.intent.requestId,actorRef: f.args.actorRef }),/MINT_RETIREMENT_NOT_AVAILABLE/);
  await assert.rejects(f.reservations.reserve({ ...options,requestId: crypto.randomUUID() }),/MINT_RESERVATION_LIMIT/);
  // Only the other, still unsigned reservation can release its quota slot.
  const other = races.find(r => r.status === 'fulfilled').value;
  assert.equal((await f.reservations.retireUnsent({ requestId: other.requestId,actorRef: f.args.actorRef })).phase,'retired');
  await createInventoryRegistrar({ pool: f.pools.inventory })(descriptor(901));
  const replacement = await f.reservations.reserve({ ...options,requestId: crypto.randomUUID() });
  assert.notEqual(replacement.sourceMint,f.intent.sourceMint);
  assert.equal((await f.reservations.reserve({ ...options,requestId: f.intent.requestId })).phase,'quarantined');
});

test('occupied mint is rejected before an approval; quarantined signed attempts cannot be retired', async t => {
  const f = await fixture(t,{ prepare: false });
  f.chain.occupied = true;
  await assert.rejects(f.reservations.prepare(f.args),/MINT_ALREADY_OCCUPIED/);
  assert.equal((await f.pools.owner.query('SELECT count(*)::int AS n FROM sol_rewards.launch_approvals')).rows[0].n,0);
  f.chain.occupied = false;
  const prepared = await f.reservations.prepare(f.args); prepared.transaction.sign([f.wallet]);
  await f.signer.signApproved({ ...f.signArgs,walletTransactionBase64: Buffer.from(prepared.transaction.serialize()).toString('base64') });
  f.chain.height = 501; await f.delivery({ allowBroadcast: true }).dispatchOne();
  await assert.rejects(f.reservations.retireUnsent({ requestId: f.intent.requestId,actorRef: f.args.actorRef }),/MINT_RETIREMENT_NOT_AVAILABLE/);
  assert.equal(await f.state(),'quarantined');
});

test('mint signature preserves wallet signature; complete bytes and audit commit together; real SDK lock proof finalizes', async t => {
  const f = await fixture(t),first = await f.signer.signApproved(f.signArgs),second = await f.signer.signApproved(f.signArgs);
  assert.deepEqual(first,second); assert.equal(await f.state(),'signed');
  const row = await f.saved(),full = decodeLaunchTransaction(row.transaction_base64),partial = decodeLaunchTransaction(f.signArgs.walletTransactionBase64);
  assert.deepEqual(full.signatures[0],partial.signatures[0]); await verifyTransactionSignatures(full);
  assert.ok(!JSON.stringify(first).includes(row.transaction_base64));
  const send = await f.delivery({ allowBroadcast: true }).dispatchOne(); assert.equal(send.code,'SUBMISSION_ACCEPTED');
  f.chain.status = { slot: 110,confirmationStatus: 'finalized',err: null };
  const final = await f.delivery().reconcile({ requestId: f.intent.requestId });
  assert.equal(final.code,'FINALIZED'); assert.equal(await f.state(),'finalized');
  assert.equal((await f.pools.owner.query('SELECT lock_verified FROM sol_rewards.coin_state')).rows[0].lock_verified,true);
  const audit = (await f.pools.owner.query('SELECT * FROM sol_rewards.audit_events WHERE aggregate_id=$1 ORDER BY sequence',[`mainnet-beta:${f.intent.sourceMint}`])).rows;
  await verifyAuditPage(audit);
  const serialized = JSON.stringify(audit);
  for (const value of [row.transaction_base64,f.signArgs.walletTransactionBase64,f.vault.descriptor.keyHandle,Buffer.from(f.args.signatureBytes).toString('base64')]) assert.ok(!serialized.includes(value));
  assert.equal(f.chain.sent.length,1);
});

test('wrong actor, changed blockhash, invalid wallet signature and extra mint signature cannot reach custody', async t => {
  const f = await fixture(t); let calls = 0;
  const signer = createRestrictedMintSigner({ pool: f.pools.mint_signer,connection: f.connection,vaultReader: { signMessage: async (...args) => { calls++; return f.vault.reader.signMessage(...args); } } });
  await assert.rejects(signer.signApproved({ ...f.signArgs,actorRef: 'b'.repeat(64) }),/MINT_SIGNING_RESERVATION_MISMATCH/);
  const changed = decodeLaunchTransaction(f.signArgs.walletTransactionBase64); changed.message.recentBlockhash = publicKey('changed-hash'); changed.sign([f.wallet]);
  await assert.rejects(signer.signApproved({ ...f.signArgs,walletTransactionBase64: Buffer.from(changed.serialize()).toString('base64') }),/APPROVAL_MESSAGE_CORRUPTED/);
  const invalid = decodeLaunchTransaction(f.signArgs.walletTransactionBase64); invalid.signatures[0][0] ^= 1;
  await assert.rejects(signer.signApproved({ ...f.signArgs,walletTransactionBase64: Buffer.from(invalid.serialize()).toString('base64') }),/INVALID_TRANSACTION_SIGNATURE/);
  invalid.signatures[1][0] = 1;
  await assert.rejects(signer.signApproved({ ...f.signArgs,walletTransactionBase64: Buffer.from(invalid.serialize()).toString('base64') }),/WALLET_ONLY_SIGNATURE_REQUIRED/);
  assert.equal(calls,0); assert.equal(await f.saved(),undefined);
});

test('signing refreshes program, occupancy, blockhash and simulation checks; preparation is not sufficient', async t => {
  const f = await fixture(t); let calls = 0;
  const signer = createRestrictedMintSigner({ pool: f.pools.mint_signer,connection: f.connection,vaultReader: { signMessage: async (...args) => { calls++; return f.vault.reader.signMessage(...args); } } });
  for (const [field,value,expected] of [['occupied',true,/MINT_ALREADY_OCCUPIED/],['changedProgram',true,/PROGRAM_DEPLOYMENT_CHANGED/],['height',501,/LAUNCH_APPROVAL_EXPIRED/],['failSimulation',true,/LAUNCH_SIMULATION_FAILED/],['wrongGenesis',true,/WRONG_CLUSTER/]]) {
    const old = f.chain[field]; f.chain[field] = value;
    await assert.rejects(signer.signApproved(f.signArgs),expected); f.chain[field] = old;
  }
  assert.equal(calls,0); assert.equal(await f.state(),'prepared');
});

test('audit failure before custody prevents signing; signature persistence failure safely resumes exact message', async t => {
  const f = await fixture(t); let calls = 0;
  const vaultReader = { signMessage: async (...args) => { calls++; return f.vault.reader.signMessage(...args); } };
  const blocked = createRestrictedMintSigner({ pool: failurePool(f.pools.mint_signer,/INSERT INTO sol_rewards.audit_events/),connection: f.connection,vaultReader });
  await assert.rejects(blocked.signApproved(f.signArgs),/PRIVATE_FAILURE_SENTINEL/); assert.equal(calls,0); assert.equal(await f.state(),'prepared');
  const interrupted = createRestrictedMintSigner({ pool: failurePool(f.pools.mint_signer,/INSERT INTO sol_rewards.launch_signed_transactions/),connection: f.connection,vaultReader });
  await assert.rejects(interrupted.signApproved(f.signArgs),/PRIVATE_FAILURE_SENTINEL/); assert.equal(calls,1); assert.equal(await f.saved(),undefined); assert.equal(await f.state(),'signing');
  await f.signer.resumeApproved({ requestId: f.intent.requestId,actorRef: f.args.actorRef }); assert.equal(await f.state(),'signed');
  assert.equal((await f.pools.owner.query('SELECT count(*)::int AS n FROM sol_rewards.mint_signing_intents')).rows[0].n,1);
});

test('lost authorization COMMIT never reaches the key; a reload resumes the stored wallet signature', async t => {
  const f = await fixture(t); let calls = 0;
  const signer = createRestrictedMintSigner({ pool: failurePool(f.pools.mint_signer,/^COMMIT$/,{ afterQuery: true }),connection: f.connection,
    vaultReader: { signMessage: async (...args) => { calls++; return f.vault.reader.signMessage(...args); } } });
  await assert.rejects(signer.signApproved(f.signArgs),/PRIVATE_FAILURE_SENTINEL/);
  assert.equal(calls,0); assert.equal(await f.state(),'signing'); assert.equal(await f.saved(),undefined);
  await assert.rejects(f.signer.resumeApproved({ requestId: f.intent.requestId,actorRef: 'f'.repeat(64) }),/MINT_SIGNING_RESERVATION_MISMATCH/);
  await f.signer.resumeApproved({ requestId: f.intent.requestId,actorRef: f.args.actorRef });
  const saved = await f.saved();
  assert.equal(saved.message_hash,f.prepared.messageHash);
});

test('concurrent initial custody calls cannot create different signatures, transactions or signing identities', async t => {
  const f = await fixture(t);
  const results = await Promise.all(Array.from({ length: 6 },() => f.signer.signApproved(f.signArgs)));
  assert.equal(new Set(results.map(result => result.transactionHash)).size,1);
  assert.equal(new Set(results.map(result => result.signature)).size,1);
  for (const table of ['mint_signing_intents','launch_signed_transactions','launch_submission_state']) assert.equal((await f.pools.owner.query(`SELECT count(*)::int AS n FROM sol_rewards.${table}`)).rows[0].n,1);
});

test('lost signed COMMIT response and concurrent retries yield one immutable signed transaction', async t => {
  const f = await fixture(t);
  const signer = createRestrictedMintSigner({ pool: failurePool(f.pools.mint_signer,/^COMMIT$/,{ afterQuery: true,occurrence: 2 }),connection: f.connection,vaultReader: f.vault.reader });
  await assert.rejects(signer.signApproved(f.signArgs),/PRIVATE_FAILURE_SENTINEL/);
  const results = await Promise.all(Array.from({ length: 8 },() => f.signer.signApproved(f.signArgs)));
  assert.equal(new Set(results.map(result => result.transactionHash)).size,1);
  assert.equal((await f.pools.owner.query('SELECT count(*)::int AS n FROM sol_rewards.launch_signed_transactions')).rows[0].n,1);
  assert.equal((await f.pools.owner.query("SELECT count(*)::int AS n FROM sol_rewards.audit_events WHERE envelope->>'eventType'='mint.signed'")).rows[0].n,1);
});

test('broadcast disabled by default; unknown send repeats identical bytes, then expiry quarantines without a replacement', async t => {
  const f = await fixture(t); await f.signer.signApproved(f.signArgs);
  await assert.rejects(f.delivery().dispatchOne(),/LAUNCH_BROADCAST_DISABLED/); assert.equal(f.chain.sent.length,0);
  f.chain.sendError = true;
  const delivery = f.delivery({ allowBroadcast: true });
  assert.equal((await delivery.dispatchOne()).code,'SUBMISSION_UNKNOWN');
  assert.equal((await delivery.dispatchOne()).code,'SUBMISSION_UNKNOWN');
  assert.ok(f.chain.sent[0].equals(f.chain.sent[1]));
  f.chain.height = 501;
  assert.equal((await delivery.dispatchOne()).code,'EXPIRED_UNRESOLVED');
  assert.equal(await f.state(),'quarantined'); assert.equal(await delivery.dispatchOne(),null);
  assert.equal((await f.delivery().reconcile({ requestId: f.intent.requestId })).code,'EXPIRED_UNRESOLVED');
  f.chain.status = { slot: 110,confirmationStatus: 'finalized',err: null };
  assert.equal((await f.delivery().reconcile({ requestId: f.intent.requestId })).code,'FINALIZED');
  assert.equal(f.chain.sent.length,2);
});

test('expired unsubmitted hash and failed finalized transaction remain quarantined, never successful', async t => {
  const f = await fixture(t); await f.signer.signApproved(f.signArgs);
  f.chain.height = 501;
  assert.equal((await f.delivery({ allowBroadcast: true }).dispatchOne()).code,'EXPIRED_UNRESOLVED');
  f.chain.status = { slot: 110,confirmationStatus: 'finalized',err: { InstructionError: [2,'Custom'] } };
  assert.equal((await f.delivery().reconcile({ requestId: f.intent.requestId })).code,'CHAIN_FAILURE');
  assert.equal(f.chain.sent.length,0); assert.equal(await f.state(),'quarantined');
  assert.equal((await f.pools.owner.query('SELECT count(*)::int AS n FROM sol_rewards.launch_lock_proofs')).rows[0].n,0);
});

test('RPC failure and retry exhaustion are bounded, audited and cannot create an alternate send', async t => {
  const f = await fixture(t); await f.signer.signApproved(f.signArgs);
  const original = f.connection.getSignatureStatuses;
  f.connection.getSignatureStatuses = async () => { throw new Error('SECRET_RPC_CREDENTIAL_SENTINEL'); };
  const delivery = f.delivery({ allowBroadcast: true,maximumAttempts: 1 });
  assert.equal((await delivery.dispatchOne()).code,'READ_UNAVAILABLE'); assert.equal(f.chain.sent.length,0);
  f.connection.getSignatureStatuses = original; f.chain.sendError = true;
  assert.equal((await delivery.dispatchOne()).code,'SUBMISSION_UNKNOWN');
  assert.equal((await delivery.dispatchOne()).code,'RETRY_LIMIT');
  assert.equal(await f.state(),'quarantined'); assert.equal(f.chain.sent.length,1);
  const events = (await f.pools.owner.query("SELECT envelope FROM sol_rewards.audit_events WHERE envelope->>'eventType'='launch.observed'")).rows.map(row => row.envelope);
  assert.ok(events.filter(event => ['READ_UNAVAILABLE','SUBMISSION_UNKNOWN'].includes(event.observationCode)).every(event => event.severity === 'ERROR' && event.outcome === 'unavailable'));
  assert.ok(!JSON.stringify(events).includes('SECRET_RPC_CREDENTIAL_SENTINEL'));
});

test('database or audit failure before submission makes zero network calls', async t => {
  const f = await fixture(t); await f.signer.signApproved(f.signArgs);
  const delivery = f.delivery({ allowBroadcast: true,pool: failurePool(f.pools.launch_sender,/INSERT INTO sol_rewards.launch_observations/) });
  await assert.rejects(delivery.dispatchOne(),/PRIVATE_FAILURE_SENTINEL/); assert.equal(f.chain.sent.length,0);
  assert.equal((await f.pools.owner.query('SELECT attempt_count FROM sol_rewards.launch_submission_state')).rows[0].attempt_count,0);
  const failure = publicFailure(new Error('SECRET_RPC_CREDENTIAL_SENTINEL')); assert.deepEqual(failure,{ code: 'INTERNAL_ERROR',status: 500 });
});

test('stale sender lease cannot acknowledge; takeover resends only the saved signed bytes', async t => {
  const f = await fixture(t); await f.signer.signApproved(f.signArgs);
  f.chain.sendHook = async () => {
    await f.pools.owner.query("UPDATE sol_rewards.launch_submission_state SET lease_until=clock_timestamp()-interval '1 second'");
    f.chain.sendHook = null;
    assert.equal((await f.delivery({ allowBroadcast: true }).dispatchOne()).code,'SUBMISSION_ACCEPTED');
  };
  await assert.rejects(f.delivery({ allowBroadcast: true }).dispatchOne(),/LAUNCH_LEASE_LOST/);
  assert.equal(f.chain.sent.length,2); assert.ok(f.chain.sent[0].equals(f.chain.sent[1]));
  assert.equal((await f.pools.owner.query('SELECT lease_epoch::text FROM sol_rewards.launch_submission_state')).rows[0].lease_epoch,'2');
});

test('database privileges prevent history mutation, key-handle reads, proof forgery and unreserved approvals', async t => {
  const f = await fixture(t); await f.signer.signApproved(f.signArgs);
  for (const pool of [f.pools.reader,f.pools.writer,f.pools.reserver,f.pools.launch_sender]) await assert.rejects(pool.query('SELECT key_handle FROM sol_rewards.mint_inventory'),/permission denied/);
  for (const pool of [f.pools.reader,f.pools.writer,f.pools.reserver]) await assert.rejects(pool.query('SELECT * FROM sol_rewards.launch_signed_transactions'),/permission denied/);
  await assert.rejects(f.pools.owner.query('DELETE FROM sol_rewards.launch_signed_transactions'),/APPEND_ONLY/);
  await assert.rejects(f.pools.owner.query('TRUNCATE sol_rewards.mint_lifecycle'),/APPEND_ONLY/);
  await assert.rejects(f.pools.launch_sender.query("UPDATE sol_rewards.launch_submission_state SET outcome='finalized'"),/REWARD_LOCK_PROOF_REQUIRED/);
  await assert.rejects(f.pools.launch_sender.query('INSERT INTO sol_rewards.launch_lock_proofs(proof_id) VALUES($1)',[crypto.randomUUID()]),/permission denied/);
  await assert.rejects(f.pools.owner.query(`INSERT INTO sol_rewards.launch_approvals SELECT
    $1::uuid,cluster,source_mint,policy_hash,intent_hash,actor_ref,challenge_id,challenge,authorization_signature,authorization_hash,
    intent,stage,message_base64,message_hash,deployment_hash,program_pins,lookup_tables,last_valid_block_height,simulation_slot,simulation_hash,created_at
    FROM sol_rewards.launch_approvals LIMIT 1`,[crypto.randomUUID()]),/MINT_RESERVATION_REQUIRED/);
});

test('official bootstrap serializes contenders and requires a finalized SDK lock before children', async t => {
  const f = await fixture(t,{ official: true });
  const config = { deploymentId: f.deploymentId,policyTemplate: f.policyTemplate,actorRef: f.args.actorRef,walletAddress: f.intent.walletAddress };
  await createInventoryRegistrar({ pool: f.pools.inventory })(descriptor(910));
  assert.equal((await f.reservations.deploymentStatus(config)).officialReady,false);
  assert.equal((await f.reservations.reserveForDeployment({ ...config,official: true,requestId: f.intent.requestId })).sourceMint,f.intent.sourceMint);
  await assert.rejects(f.reservations.reserveForDeployment({ ...config,official: false,requestId: crypto.randomUUID() }),/OFFICIAL_LAUNCH_NOT_FINALIZED/);
  const races = await Promise.allSettled(Array.from({ length: 10 },() => f.reservations.reserveForDeployment({ ...config,official: true,requestId: crypto.randomUUID() })));
  assert.ok(races.every(r => r.status === 'rejected' && /OFFICIAL_LAUNCH_IN_PROGRESS/.test(r.reason.message)));
  await f.signer.signApproved(f.signArgs); await f.delivery({ allowBroadcast: true }).dispatchOne();
  f.chain.status = { slot: 110,confirmationStatus: 'confirmed',err: null };
  await f.delivery().reconcile({ requestId: f.intent.requestId });
  assert.equal((await f.reservations.deploymentStatus(config)).officialReady,false);
  f.chain.status.confirmationStatus = 'finalized';
  assert.equal((await f.delivery().reconcile({ requestId: f.intent.requestId })).code,'FINALIZED');
  assert.equal((await f.reservations.deploymentStatus(config)).officialReady,true);
  const child = await f.reservations.reserveForDeployment({ ...config,official: false,requestId: crypto.randomUUID() });
  assert.equal(child.officialMint,f.intent.sourceMint); assert.equal(child.policyHash,f.intent.policyHash);
  assert.notEqual(child.sourceMint,f.intent.sourceMint);
  await assert.rejects(f.reservations.reserveForDeployment({ ...config,official: false,requestId: crypto.randomUUID(),policyTemplate: { ...f.policyTemplate,workerAddress: publicKey('impostor') } }),/DEPLOYMENT_POLICY_CHANGED/);
  await assert.rejects(f.pools.reserver.query('UPDATE sol_rewards.official_launch_bindings SET source_mint=$1',[descriptor(910).sourceMint]),/permission denied/);
  await verifyAuditPage((await f.pools.owner.query('SELECT * FROM sol_rewards.audit_events WHERE aggregate_id=$1 ORDER BY sequence',[`mainnet-beta:${f.intent.sourceMint}`])).rows);
});

test('bootstrap replacement requires retired unsigned inventory and preserves prior bindings', async t => {
  const f = await fixture(t,{ prepare: false,official: true });
  const config = { deploymentId: f.deploymentId,policyTemplate: f.policyTemplate,actorRef: f.args.actorRef,walletAddress: f.intent.walletAddress };
  await createInventoryRegistrar({ pool: f.pools.inventory })(descriptor(911));
  await f.reservations.retireUnsent({ requestId: f.intent.requestId,actorRef: f.args.actorRef });
  const replacement = await f.reservations.reserveForDeployment({ ...config,official: true,requestId: crypto.randomUUID() });
  assert.notEqual(replacement.sourceMint,f.intent.sourceMint);
  assert.equal((await f.reservations.deploymentStatus(config)).officialMint,replacement.sourceMint);
  assert.equal((await f.pools.owner.query('SELECT count(*)::int AS n FROM sol_rewards.official_launch_bindings')).rows[0].n,2);
  assert.equal(await f.state(),'retired');
  const signed = await fixture(t,{ official: true }); await signed.signer.signApproved(signed.signArgs);
  await assert.rejects(signed.reservations.retireUnsent({ requestId: signed.intent.requestId,actorRef: signed.args.actorRef }),/MINT_RETIREMENT_NOT_AVAILABLE|SIGNED_MINT_RECONCILIATION_REQUIRED/);
});

function gatewayFor(f,options = {}) {
  return createLaunchGateway({ pool: f.pools.reserver,reservations: f.reservations,signer: f.signer,delivery: f.delivery({ allowBroadcast: true }),
    deploymentId: f.deploymentId,policyTemplate: f.policyTemplate,allowCreation: true,allowSigning: true,allowBroadcast: true,...options });
}
const gatewayRequest = (f,gateway,request) => gateway.handle({ actorRef: f.args.actorRef,request });
const metadataRequest = f => ({ action: 'challenge',requestId: f.intent.requestId,name: f.intent.name,symbol: f.intent.symbol,metadataUri: f.intent.metadataUri,firstBuyLamports: '0' });
async function gatewayPrepare(f,gateway) {
  const challenge = await gatewayRequest(f,gateway,metadataRequest(f));
  const key = createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420','hex'),f.wallet.secretKey.subarray(0,32)]),format: 'der',type: 'pkcs8' });
  return gatewayRequest(f,gateway,{ action: 'prepare',requestId: f.intent.requestId,authorizationSignature: sign(null,Buffer.from(challenge.message),key).toString('base64') });
}

test('gateway wallet authorization, custody and paused finality recovery use the pinned SDK', async t => {
  const f = await fixture(t,{ prepare: false,official: true }),gateway = gatewayFor(f);
  const a = await gatewayRequest(f,gateway,metadataRequest(f)),b = await gatewayRequest(f,gateway,metadataRequest(f));
  assert.deepEqual(a,b); assert.equal(a.intent.sourceMint,a.policy.officialMint);
  await assert.rejects(gatewayRequest(f,gateway,{ ...metadataRequest(f),name: 'Changed' }),/LAUNCH_CHALLENGE_CONFLICT/);
  const prepared = await gatewayPrepare(f,gateway),wire = decodeLaunchTransaction(prepared.transactionBase64); wire.sign([f.wallet]);
  const submitted = await gatewayRequest(f,gateway,{ action: 'submit',requestId: f.intent.requestId,walletTransactionBase64: Buffer.from(wire.serialize()).toString('base64') });
  assert.equal(submitted.phase,'signed'); assert.equal(submitted.signature,bs58.encode(wire.signatures[0]));
  f.chain.status = { slot: 110,confirmationStatus: 'finalized',err: null };
  const paused = gatewayFor(f,{ allowCreation: false,allowSigning: false,allowBroadcast: false });
  const final = await gatewayRequest(f,paused,{ action: 'status',requestId: f.intent.requestId });
  assert.equal(final.phase,'finalized'); assert.equal(final.outcome,'finalized');
  const options = await gatewayRequest(f,paused,{ action: 'options' }); assert.equal(options.launchEnabled,false); assert.equal(options.officialReady,true);
});

test('gateway rejects caller economics, wrong actors and disabled signing before custody', async t => {
  const f = await fixture(t,{ prepare: false,official: true }); let calls = 0;
  const gateway = gatewayFor(f,{ signer: { signApproved: () => { calls++; } } });
  await assert.rejects(gateway.handle({ actorRef: 'b'.repeat(64),request: { action: 'status',requestId: f.intent.requestId } }),/MINT_RESERVATION_NOT_FOUND/);
  await assert.rejects(gatewayRequest(f,gateway,{ ...metadataRequest(f),officialMint: publicKey('attacker') }),/INVALID_FIELDS/);
  await gatewayRequest(f,gateway,metadataRequest(f));
  await assert.rejects(gatewayRequest(f,gateway,{ action: 'prepare',requestId: f.intent.requestId,authorizationSignature: Buffer.alloc(64).toString('base64') }),/INVALID_WALLET_AUTHORIZATION/);
  await assert.rejects(gatewayRequest(f,gatewayFor(f,{ allowCreation: false }),{ action: 'reserve',requestId: crypto.randomUUID(),walletAddress: f.intent.walletAddress,official: true }),/LAUNCH_DISABLED/);
  await assert.rejects(gatewayRequest(f,gatewayFor(f,{ allowSigning: false }),{ action: 'submit',requestId: f.intent.requestId,walletTransactionBase64: 'AAAA' }),/LAUNCH_SIGNING_DISABLED/);
  assert.equal(calls,0);
});

test('private launch HTTP authenticates before work and limits logs to fixed fields', async t => {
  const f = await fixture(t,{ prepare: false,official: true }),token = '7'.repeat(64),logs = [];
  const server = createLaunchGatewayServer({ gateway: gatewayFor(f),token,log: value => logs.push(value) });
  const address = await server.listen(); t.after(() => server.close());
  const url = `http://127.0.0.1:${address.port}/v1/launch`,body = JSON.stringify({ actorRef: f.args.actorRef,request: { action: 'options' } });
  assert.equal((await fetch(url,{ method: 'POST',body })).status,401);
  const response = await fetch(url,{ method: 'POST',headers: { authorization: `Bearer ${token}`,'content-type': 'application/json' },body });
  assert.equal(response.status,200); assert.equal((await response.json()).result.officialMint,f.intent.sourceMint);
  assert.ok(!JSON.stringify(logs).includes(token)); assert.ok(!JSON.stringify(logs).includes(f.args.actorRef));
});


test('browser reviews SDK bytes and recovers a lost submit response without another signature', async t => {
  const f = await fixture(t,{ prepare: false,official: true }),gateway = gatewayFor(f);
  let messages = 0,transactions = 0,lost = true,saved;
  const privateKey = createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420','hex'),f.wallet.secretKey.subarray(0,32)]),format: 'der',type: 'pkcs8' });
  const wallet = { address: f.intent.walletAddress,network: 'mainnet-beta',provider: { publicKey: f.wallet.publicKey,
    signMessage: async bytes => { messages++; return { signature: sign(null,bytes,privateKey) }; },
    signTransaction: async tx => { transactions++; tx.sign([f.wallet]); return tx; } } };
  const client = createSolLaunchClient({ invoke: async request => { const result = await gatewayRequest(f,gateway,request); if (request.action === 'submit' && lost) { lost = false; throw new Error('lost response'); } return result; },wallet: () => wallet,
    loadSdk: async () => ({ pump,web3,spl,BN }),connection: async () => f.connection,persist: row => { saved = row; } });
  const options = await gatewayRequest(f,gateway,{ action: 'options' });
  const row = { requestId: f.intent.requestId,walletAddress: wallet.address,phase: 'local',official: true,name: f.intent.name,symbol: f.intent.symbol,metadataUri: f.intent.metadataUri,firstBuyLamports: '0' };
  await assert.rejects(client.run(row,options),/lost response/);
  assert.equal(saved.phase,'prepared'); assert.equal(messages,1); assert.equal(transactions,1);
  f.chain.status = { slot: 110,confirmationStatus: 'finalized',err: null };
  assert.equal((await client.run(saved,{ ...options,launchEnabled: false })).phase,'finalized');
  assert.equal(messages,1); assert.equal(transactions,1); assert.equal(f.chain.sent.length,1);
});

test('browser rejects changed targets before prompting and parses SOL without floating point', async t => {
  const f = await fixture(t,{ prepare: false,official: true }),gateway = gatewayFor(f); let prompts = 0;
  const options = await gatewayRequest(f,gateway,{ action: 'options' });
  const client = createSolLaunchClient({ invoke: async request => { const value = await gatewayRequest(f,gateway,request); return request.action === 'reserve' ? { ...value,policy: { ...value.policy,officialMint: publicKey('attacker') } } : value; },
    wallet: () => ({ address: f.intent.walletAddress,network: 'mainnet-beta',provider: { publicKey: f.wallet.publicKey,signMessage: () => { prompts++; } } }),loadSdk: async () => ({ pump,web3,spl,BN }),connection: () => {},persist: () => {} });
  await assert.rejects(client.run({ requestId: f.intent.requestId,walletAddress: f.intent.walletAddress,official: true,phase: 'local' },options),/policy changed/);
  assert.equal(prompts,0); assert.equal(solLamports('1.000000001'),'1000000001'); assert.equal(solLamports('0'),'0');
  for (const value of ['1e-9','0.0000000001','-1','01','NaN']) assert.throws(() => solLamports(value));
});

test('missing browser SDK stops before reservation or wallet authorization', async () => {
  const calls = [],walletAddress = publicKey('sdk-unavailable-wallet');
  const client = createSolLaunchClient({ invoke: request => { calls.push(request); throw new Error('Unexpected network request'); },
    wallet: () => ({ address: walletAddress,network: 'mainnet-beta',provider: { publicKey: new web3.PublicKey(walletAddress),signMessage: () => { calls.push('wallet'); } } }),
    loadSdk: () => { throw new Error('Verification SDK unavailable'); },connection: () => {},persist: () => {} });
  await assert.rejects(client.run({ requestId: crypto.randomUUID(),walletAddress,official: true,phase: 'local' },{ launchEnabled: true }),/Verification SDK unavailable/);
  assert.deepEqual(calls,[]);
});

test('mint custody works through the private client and paused recovery cannot create another signature', async t => {
  const { createMintSignerServer,createMintSignerClient } = await import('../src/mint-signer-http.js');
  const f = await fixture(t),token = '9'.repeat(64),server = createMintSignerServer({ signer: f.signer,token,allowSigning: true });
  const address = await server.listen(); t.after(() => server.close());
  const client = createMintSignerClient({ url: `http://127.0.0.1:${address.port}`,token });
  const signed = await client.signApproved(f.signArgs);
  assert.deepEqual(await client.resumeApproved(f.signArgs),signed);
  await assert.rejects(client.signApproved({ ...f.signArgs,actorRef: 'b'.repeat(64) }),/PRIVATE_SIGNER_UNAVAILABLE/);
  const paused = createMintSignerServer({ token,signer: createRestrictedMintSigner({ pool: f.pools.mint_signer,connection: f.connection,vaultReader: { signMessage() { throw new Error('PRIVATE_SENTINEL'); } } }) });
  const pausedAddress = await paused.listen(); t.after(() => paused.close());
  const recovery = createMintSignerClient({ url: `http://127.0.0.1:${pausedAddress.port}`,token });
  assert.deepEqual(await recovery.resumeApproved(f.signArgs),signed);
  await assert.rejects(recovery.signApproved(f.signArgs),/PRIVATE_SIGNER_UNAVAILABLE/);
});

test('gateway history restores issued metadata and preserves retired official attempts after replacement', async t => {
  const f = await fixture(t,{ official: true,prepare: false }),gateway = gatewayFor(f);
  await gatewayRequest(f,gateway,metadataRequest(f));
  let history = await gatewayRequest(f,gateway,{ action: 'history',walletAddress: f.intent.walletAddress });
  assert.equal(history.attempts.length,1); assert.equal(history.attempts[0].metadataUri,f.intent.metadataUri); assert.equal(history.attempts[0].policy,undefined);
  await gatewayRequest(f,gateway,{ action: 'retire',requestId: f.intent.requestId });
  await createInventoryRegistrar({ pool: f.pools.inventory })(descriptor(922));
  await gatewayRequest(f,gateway,{ action: 'reserve',requestId: crypto.randomUUID(),walletAddress: f.intent.walletAddress,official: true });
  history = await gatewayRequest(f,gateway,{ action: 'history',walletAddress: f.intent.walletAddress });
  assert.equal(history.attempts.length,2); assert.equal(history.attempts[0].phase,'reserved'); assert.equal(history.attempts[1].phase,'retired');
  assert.equal((await gatewayRequest(f,gateway,{ action: 'status',requestId: f.intent.requestId })).phase,'retired');
  assert.deepEqual((await gateway.handle({ actorRef: 'b'.repeat(64),request: { action: 'history',walletAddress: f.intent.walletAddress } })).attempts,[]);
});
