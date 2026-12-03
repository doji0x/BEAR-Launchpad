import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import pg from 'pg';
import { createLedger } from '../src/ledger.js';
import { claimMessages, acknowledgeMessage } from '../src/outbox.js';
import { verifyAuditPage } from '../src/journal.js';
import { completePolicy, mint, receipt } from './fixtures.js';
import { draftPolicy } from '../../../base44/shared/solRewards/policy.js';

let owner, writer, reader, ledger;
let counter = 0;
before(async () => {
  assert.ok(process.env.BULLPAD_TEST_DATABASE_CONFIG, 'Run npm test or npm run test:database to provision the disposable database.');
  const options = JSON.parse(process.env.BULLPAD_TEST_DATABASE_CONFIG);
  assert.equal(options.host, '127.0.0.1');
  assert.equal(options.application_name, 'bullpad-disposable-test');
  owner = new pg.Pool(options);
  await owner.query(await readFile(new URL('../migrations/001_foundation.sql', import.meta.url), 'utf8'));
  for (const role of ['sol_rewards_writer', 'sol_rewards_reader']) {
    if (!(await owner.query('SELECT 1 FROM pg_roles WHERE rolname=$1', [role])).rowCount) await owner.query(`CREATE ROLE ${role} NOLOGIN`);
  }
  await owner.query(await readFile(new URL('../migrations/worker-grants.sql', import.meta.url), 'utf8'));
  writer = new pg.Pool({ ...options, options: '-c role=sol_rewards_writer' });
  reader = new pg.Pool({ ...options, options: '-c role=sol_rewards_reader' });
  // Explicit fixture verifier. Production does not ship with an identity verifier.
  ledger = createLedger({ pool: writer, verifyReceipt: async fixture => fixture });
});
after(async () => {
  await Promise.all([writer?.end(), reader?.end(), owner?.end()]);
});

async function coin({ verified = true } = {}) {
  const sourceMint = mint(counter++);
  const registered = await ledger.registerPendingCoin({ sourceMint, policy: completePolicy() });
  // Fixture setup only. The worker role cannot grant itself lock verification.
  if (verified) await owner.query('UPDATE sol_rewards.coin_state SET lock_verified=true WHERE source_mint=$1', [sourceMint]);
  return { ...registered, receipt: receipt(sourceMint, registered.policyHash) };
}
async function total(sourceMint) {
  const { rows: [row] } = await writer.query('SELECT worker_received::text,rounding_dust FROM sol_rewards.coin_state WHERE source_mint=$1', [sourceMint]);
  return row;
}

test('registration requires complete inputs and concurrent registration cannot replace a policy', async () => {
  const sourceMint = mint(counter++);
  await assert.rejects(ledger.registerPendingCoin({ sourceMint, policy: draftPolicy() }), /POLICY_INCOMPLETE/);
  const results = await Promise.all(Array.from({ length: 8 }, () => ledger.registerPendingCoin({ sourceMint, policy: completePolicy() })));
  assert.equal(results.filter(result => !result.duplicate).length, 1);
  const changed = completePolicy(); changed.maximumSlippageBps = 101;
  await assert.rejects(ledger.registerPendingCoin({ sourceMint, policy: changed }), /COIN_POLICY_CONFLICT/);
  const { rows: [row] } = await writer.query('SELECT lock_verified FROM sol_rewards.coin_state WHERE source_mint=$1', [sourceMint]);
  assert.equal(row.lock_verified, false);
});

test('unverified launch, missing verifier, wrong recipient and unfinalized evidence cannot credit', async () => {
  const c = await coin({ verified: false });
  await assert.rejects(ledger.ingestReceipt(c.receipt), /REWARD_LOCK_UNVERIFIED/);
  await assert.rejects(createLedger({ pool: writer }).ingestReceipt(c.receipt), /RECEIPT_VERIFIER_REQUIRED/);
  await owner.query('UPDATE sol_rewards.coin_state SET lock_verified=true WHERE source_mint=$1', [c.sourceMint]);
  await assert.rejects(ledger.ingestReceipt({ ...c.receipt, recipient: completePolicy().treasuryAddress }), /WRONG_REWARD_RECIPIENT/);
  await assert.rejects(ledger.ingestReceipt({ ...c.receipt, commitment: 'confirmed' }), /UNFINALIZED_RECEIPT/);
  assert.equal((await total(c.sourceMint)).worker_received, '0');
});

test('twenty concurrent deliveries credit one receipt once; conflicting replay is rejected', async () => {
  const c = await coin();
  const results = await Promise.all(Array.from({ length: 20 }, () => ledger.ingestReceipt(c.receipt)));
  assert.equal(results.filter(r => !r.duplicate).length, 1);
  assert.equal(new Set(results.map(r => r.receiptId)).size, 1);
  assert.equal((await total(c.sourceMint)).worker_received, '9000');
  await assert.rejects(ledger.ingestReceipt({ ...c.receipt, amountLamports: '18000' }), /RECEIPT_CONFLICT/);
  const { rows } = await writer.query('SELECT purpose,amount_lamports::text FROM sol_rewards.ledger_entries WHERE receipt_id=$1 ORDER BY purpose', [results[0].receiptId]);
  assert.deepEqual(rows, [{ purpose: 'child', amount_lamports: '7400' }, { purpose: 'official', amount_lamports: '1500' }, { purpose: 'operations', amount_lamports: '100' }]);
});

test('concurrent distinct receipts serialize per coin and cumulative rounding remains exact', async () => {
  const c = await coin();
  await Promise.all(Array.from({ length: 30 }, (_, i) => ledger.ingestReceipt(receipt(c.sourceMint, c.policyHash, i, '3'))));
  assert.deepEqual(await total(c.sourceMint), { worker_received: '90', rounding_dust: 0 });
  const { rows } = await writer.query(`SELECT purpose,sum(l.amount_lamports)::text AS total FROM sol_rewards.ledger_entries l
    JOIN sol_rewards.receipts r USING (receipt_id) WHERE source_mint=$1 GROUP BY purpose ORDER BY purpose`, [c.sourceMint]);
  assert.deepEqual(rows, [{ purpose: 'child', total: '74' }, { purpose: 'official', total: '15' }, { purpose: 'operations', total: '1' }]);
});

for (const [table, when] of [['audit_events', 'true'], ['ledger_entries', 'true'], ['outbox_messages', "NEW.topic='receipt.recorded'"]]) {
  test(`failure writing ${table} rolls back receipt, allocations, audit and queue; replay recovers`, async () => {
    const c = await coin();
    const { rows: [beforeCount] } = await owner.query('SELECT count(*)::text AS count FROM sol_rewards.audit_events');
    await owner.query(`CREATE FUNCTION sol_rewards.inject_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF ${when} THEN RAISE EXCEPTION 'FIXTURE_STORAGE_FAILURE'; END IF; RETURN NEW; END; $$;
      CREATE TRIGGER fixture_failure BEFORE INSERT ON sol_rewards.${table} FOR EACH ROW EXECUTE FUNCTION sol_rewards.inject_failure()`);
    try { await assert.rejects(ledger.ingestReceipt(c.receipt), /FIXTURE_STORAGE_FAILURE/); }
    finally { await owner.query(`DROP TRIGGER fixture_failure ON sol_rewards.${table}; DROP FUNCTION sol_rewards.inject_failure()`); }
    assert.equal((await total(c.sourceMint)).worker_received, '0');
    assert.equal((await owner.query('SELECT count(*)::text AS count FROM sol_rewards.audit_events')).rows[0].count, beforeCount.count);
    assert.equal((await owner.query('SELECT count(*)::text AS count FROM sol_rewards.receipts WHERE source_mint=$1', [c.sourceMint])).rows[0].count, '0');
    assert.equal((await ledger.ingestReceipt(c.receipt)).duplicate, false);
    assert.equal((await ledger.ingestReceipt(c.receipt)).duplicate, true);
  });
}

test('500 coins with repeated delivery keep balances and receipt identities isolated', async () => {
  const coins = [];
  for (let batch = 0; batch < 50; batch++) {
    const group = await Promise.all(Array.from({ length: 10 }, () => coin()));
    await Promise.all(group.flatMap(c => [ledger.ingestReceipt(c.receipt), ledger.ingestReceipt(c.receipt)]));
    coins.push(...group);
  }
  const { rows } = await writer.query('SELECT worker_received::text FROM sol_rewards.coin_state WHERE source_mint=ANY($1::text[])', [coins.map(c => c.sourceMint)]);
  assert.equal(rows.length, 500); assert.ok(rows.every(row => row.worker_received === '9000'));
});

test('terminated database connection after receipt insertion rolls back and recovers on replay', async () => {
  const c = await coin();
  const failingPool = { connect: async () => {
    const client = await writer.connect();
    client.on('error', () => {});
    return { release: broken => client.release(broken), query: async (sql, params) => {
      const result = await client.query(sql, params);
      if (sql.startsWith('INSERT INTO sol_rewards.receipts')) {
        await owner.query('SELECT pg_terminate_backend($1)', [client.processID]);
        throw new Error('FIXTURE_CONNECTION_LOST');
      }
      return result;
    } };
  } };
  const interrupted = createLedger({ pool: failingPool, verifyReceipt: async value => value });
  await assert.rejects(interrupted.ingestReceipt(c.receipt), /FIXTURE_CONNECTION_LOST/);
  assert.equal((await total(c.sourceMint)).worker_received, '0');
  assert.equal((await ledger.ingestReceipt(c.receipt)).duplicate, false);
  assert.equal((await total(c.sourceMint)).worker_received, '9000');
});

test('lost COMMIT response is recovered by the same receipt identity without a second credit', async () => {
  const c = await coin();
  const uncertainPool = { connect: async () => {
    const client = await writer.connect();
    return { release: broken => client.release(broken), query: async (sql, params) => {
      const result = await client.query(sql, params);
      if (sql === 'COMMIT') throw new Error('FIXTURE_COMMIT_RESPONSE_LOST');
      return result;
    } };
  } };
  const uncertain = createLedger({ pool: uncertainPool, verifyReceipt: async value => value });
  await assert.rejects(uncertain.ingestReceipt(c.receipt), /FIXTURE_COMMIT_RESPONSE_LOST/);
  assert.equal((await ledger.ingestReceipt(c.receipt)).duplicate, true);
  assert.equal((await total(c.sourceMint)).worker_received, '9000');
});

test('noncanonical instruction paths cannot bypass receipt uniqueness', async () => {
  const c = await coin();
  for (const instructionPath of ['01/0', '1/00', '1/-1', '1/0/']) {
    await assert.rejects(ledger.ingestReceipt({ ...c.receipt, instructionPath }), /INVALID_PATH/);
  }
  assert.equal((await total(c.sourceMint)).worker_received, '0');
});

test('notification consumers have disjoint leases and old workers cannot acknowledge a reclaimed lease', async () => {
  const firstWorker = crypto.randomUUID(), secondWorker = crypto.randomUUID();
  const [a, b] = await Promise.all([
    claimMessages(writer, { workerId: firstWorker, topic: 'receipt.recorded', limit: 2 }),
    claimMessages(writer, { workerId: secondWorker, topic: 'receipt.recorded', limit: 2 }),
  ]);
  assert.equal(a.length, 2); assert.equal(b.length, 2);
  assert.equal(new Set([...a, ...b].map(m => m.messageId)).size, 4);
  const message = a[0];
  await owner.query("UPDATE sol_rewards.outbox_delivery SET lease_until=clock_timestamp()-interval '1 second',available_at='2000-01-01' WHERE message_id=$1", [message.messageId]);
  const [reclaimed] = await claimMessages(writer, { workerId: secondWorker, topic: 'receipt.recorded', limit: 1 });
  assert.equal(reclaimed.messageId, message.messageId);
  assert.equal(BigInt(reclaimed.leaseEpoch), BigInt(message.leaseEpoch) + 1n);
  assert.equal(await acknowledgeMessage(writer, { messageId: message.messageId, workerId: firstWorker, leaseEpoch: message.leaseEpoch }), false);
  assert.equal(await acknowledgeMessage(writer, { messageId: reclaimed.messageId, workerId: secondWorker, leaseEpoch: reclaimed.leaseEpoch }), true);
});

test('history is append-only, worker cannot verify locks, and public reader cannot inspect private audit', async () => {
  await assert.rejects(writer.query("UPDATE sol_rewards.coin_state SET lock_verified=true"), /permission denied/);
  await assert.rejects(writer.query("INSERT INTO sol_rewards.coin_state(cluster,source_mint,lock_verified) VALUES('mainnet-beta','fake',true)"), /permission denied/);
  await assert.rejects(writer.query('DELETE FROM sol_rewards.receipts'), /permission denied/);
  await assert.rejects(owner.query('UPDATE sol_rewards.receipts SET amount_lamports=amount_lamports'), /APPEND_ONLY/);
  await assert.rejects(owner.query('TRUNCATE sol_rewards.ledger_entries'), /APPEND_ONLY/);
  await assert.rejects(reader.query('SELECT * FROM sol_rewards.audit_events'), /permission denied/);
  const result = await reader.query('SELECT * FROM sol_rewards.public_receipts LIMIT 1');
  assert.ok(result.rows.length); assert.ok(!('envelope' in result.rows[0]));
});

test('audit pages rebuild the recorded head; DB numeric domain rejects fractional lamports', async () => {
  const c = await coin(); await ledger.ingestReceipt(c.receipt);
  const aggregate = `mainnet-beta:${c.sourceMint}`;
  const { rows } = await writer.query('SELECT event_id,aggregate_id,sequence::text,event_hash,envelope FROM sol_rewards.audit_events WHERE aggregate_id=$1 ORDER BY sequence', [aggregate]);
  const checkpoint = await verifyAuditPage(rows.slice(0, 2));
  const final = await verifyAuditPage(rows.slice(2), checkpoint);
  const { rows: [head] } = await writer.query('SELECT sequence::text,event_hash FROM sol_rewards.audit_heads WHERE aggregate_id=$1', [aggregate]);
  assert.deepEqual(final, { sequence: head.sequence, eventHash: head.event_hash });
  await assert.rejects(owner.query("SELECT '1.5'::sol_rewards.atomic_amount"), /check constraint/);
});
