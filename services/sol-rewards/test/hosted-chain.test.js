import test from 'node:test';
import assert from 'node:assert/strict';
import bs58 from 'bs58';
import { createHostedChain } from '../../../base44/shared/solRewards/hostedChain.js';
import { pump, pumpSwap } from '../src/pump-adapter.js';
import { serializeLookupTables } from '../src/launch-registry.js';
import { workerFixture, purchaseExecution, collectionExecution } from './worker-fixtures.js';
import { fundingFixture } from './funding-fixtures.js';
import { web3, spl, BN, launchFixture } from './launch-fixtures.js';
import { mint } from './fixtures.js';

async function fixture(options = {}) {
  const base = await launchFixture(); base.policy.officialMint = mint(1);
  const f = await workerFixture({ ...options, baseFixture: base });
  f.connection.getBalance = async () => 1_000_000_000;
  f.connection.getAccountInfo = async key => f.map.get(key.toBase58()) || null;
  // Only scheduling preview is stubbed. Instructions, program accounts, messages,
  // signatures, CPI logs, transfer events and buy/burn proofs use the pinned SDK.
  const previewPump = { ...pump, OnlinePumpSdk: class { async getMinimumDistributableFee() {
    return { feesQuoteMint: spl.NATIVE_MINT, distributableFees: new BN(100000), canDistribute: true };
  } } };
  const chain = createHostedChain({ web3, spl, pump: previewPump, pumpSwap, BN, bs58, connection: f.connection, wallet: f.wallet });
  const config = { policy: f.f.policy, programPins: f.snapshot.pins, lookupAddresses: [f.table.key.toBase58()], minimumCollectionLamports: '1' };
  const action = { sourceMint: f.f.intent.sourceMint, purpose: options.purpose || 'child', principal: options.purpose === 'collection' ? '0' : '1000000',
    targetMint: options.purpose === 'collection' ? null : options.purpose === 'official' ? f.f.policy.officialMint : f.f.intent.sourceMint, day: '2026-12-17' };
  async function prepare() {
    const pending = { ...await chain.prepare(action, config, '9000000'), ...action, id: crypto.randomUUID() };
    // Adapt actual hosted bytes to the existing independent RPC execution fixture.
    const row = { terms: pending.terms, signature: pending.signature, target_mint: pending.targetMint, worker_address: f.f.policy.workerAddress,
      message_base64: pending.messageBase64, lookup_tables: serializeLookupTables([f.table]),
      prepared: { transaction: web3.VersionedTransaction.deserialize(Buffer.from(pending.signedTransaction, 'base64')) } };
    return { pending, row };
  }
  return { ...f, chain, config, action, prepare };
}

for (const options of [{ purpose: 'child' }, { purpose: 'official' }, { purpose: 'child', graduated: true }, { purpose: 'official', graduated: true }]) {
  test(`Base44 signs and verifies SDK atomic purchase and burn: ${JSON.stringify(options)}`, async () => {
    const f = await fixture(options), { pending, row } = await f.prepare();
    assert.deepEqual(await f.chain.capturePrograms(), f.snapshot.pins);
    await f.chain.broadcast(pending); assert.equal(f.state.sends.length, 1);
    assert.equal(Buffer.from(f.state.sends[0]).toString('base64'), pending.signedTransaction);
    await purchaseExecution(f, row); f.state.status = { confirmationStatus: 'finalized', slot: 501, err: null };
    const receipt = await f.chain.reconcile(pending, f.config);
    assert.equal(receipt.outcome, 'succeeded'); assert.equal(receipt.burned, pending.terms.tokenUnits);
    assert.ok(BigInt(receipt.spent) <= BigInt(pending.principal)); assert.equal(receipt.fee, '5000');
    assert.equal(receipt.rent, '1000');
  });
}
test('Base44 failed burn only charges fee and uncertain finality never releases the saved transaction', async () => {
  const f = await fixture(), { pending, row } = await f.prepare();
  assert.equal(await f.chain.reconcile(pending, f.config), null);
  const failed = await purchaseExecution(f, row, { failed: true });
  f.state.status = { confirmationStatus: 'confirmed', slot: 501, err: failed.meta.err };
  assert.equal(await f.chain.reconcile(pending, f.config), null);
  f.state.status.confirmationStatus = 'finalized';
  const receipt = await f.chain.reconcile(pending, f.config);
  assert.deepEqual([receipt.outcome, receipt.spent, receipt.burned, receipt.fee], ['failed', '0', '0', '5000']);
  f.state.status = null; f.state.height = 601;
  assert.equal((await f.chain.reconcile(pending, f.config)).outcome, 'expired');
});
test('Base44 rejects unprotected balances, failed simulation, changed lock, receipt tampering and unequal burn', async () => {
  const f = await fixture();
  f.connection.getBalance = async () => 1;
  await assert.rejects(f.prepare(), /OPERATING_RESERVE_REQUIRED/);
  f.connection.getBalance = async () => 1_000_000_000;
  f.state.simulationError = 'failed'; await assert.rejects(f.prepare(), /WORKER_SIMULATION_FAILED/);
  f.state.simulationError = null;
  const { pending, row } = await f.prepare();
  await purchaseExecution(f, row, { burnDelta: 1n }); f.state.status = { confirmationStatus: 'finalized', slot: 501, err: null };
  await assert.rejects(f.chain.reconcile(pending, f.config), /BOUGHT_BURNED_MISMATCH/);
  await assert.rejects(f.chain.reconcile({ ...pending, messageHash: '0'.repeat(64) }, f.config), /SAVED_TRANSACTION_CHANGED/);
  f.snapshot.objects.config.adminRevoked = false;
  f.snapshot.state[1].data = await pump.getPumpFeeProgram(null).coder.accounts.encode('sharingConfig', f.snapshot.objects.config);
  await assert.rejects(f.prepare(), /SHARING_ADMIN_NOT_REVOKED/);
});
for (const graduated of [false, true]) {
  test(`Base44 collection credits proven creator fees and holds donations, graduated=${graduated}`, async () => {
    const f = await fixture({ purpose: 'collection', graduated }), { pending, row } = await f.prepare();
    const distribution = await fundingFixture({ fixture: f.f, payer: f.wallet, curveFee: 10000n, poolFee: graduated ? 20000n : 0n, graduated, donation: 1000n });
    // Match the worker-payer account names in the synthesized sweep instructions.
    const tx = await collectionExecution(f, row, distribution), received = graduated ? 27900 : 9900;
    tx.meta.preBalances[0] = 100000000; tx.meta.postBalances = [...tx.meta.preBalances];
    tx.meta.postBalances[0] += received - 5000;
    f.state.status = { confirmationStatus: 'finalized', slot: 501, err: null };
    const receipt = await f.chain.reconcile(pending, f.config);
    assert.equal(receipt.received, String(received));
    assert.equal(receipt.qualified, graduated ? '27000' : '9000', JSON.stringify(receipt.evidence.funding));
    assert.equal(receipt.held, '900'); assert.equal(receipt.rent, '0');
  });
}
