import test from 'node:test';
import assert from 'node:assert/strict';
import bs58 from 'bs58';
import { verifyRewardTransaction } from '../src/reward-proof.js';
import { prepareFeeCollection } from '../src/fee-collection.js';
import { assertLockedAccounts } from '../src/lock-proof.js';
import { pump } from '../src/pump-adapter.js';
import { rewardFixture } from './reward-fixtures.js';
import { launchFixture, lockSnapshot, lookupTable, lookupInfo, web3, spl, key, blockhash } from './launch-fixtures.js';
import { publicKey } from './fixtures.js';

for (const options of [{}, { version: 'legacy' }, { v2: true }, { nested: true }, { nested: true, useLookup: true }, { repetitions: 2 }]) {
  test(`authenticated distribution: ${JSON.stringify(options)}`, async () => {
    const f = await rewardFixture(options), verified = await verifyRewardTransaction(f.args);
    assert.equal(verified.outcome, 'distributed'); assert.equal(verified.distributions.length, options.repetitions ?? 1);
    const proof = verified.distributions[0];
    assert.equal(proof.receipt.amountLamports, '9000'); assert.equal(proof.evidence.treasuryLamports, '1000');
    assert.equal(proof.receipt.instructionPath, options.nested ? '1/0' : '1');
    assert.equal(proof.receipt.evidenceHash, proof.evidenceHash);
    assert.equal(proof.evidence.spendable,false); assert.equal(proof.evidence.fundingProvenance,'unverified');
    assert.equal((await verifyRewardTransaction(f.args)).distributions[0].evidenceHash, proof.evidenceHash);
  });
}

test('wallet deposits and net balances are excluded; evidence identity survives later lock snapshots', async () => {
  const f = await rewardFixture({ donation: true });
  f.tx.meta.preBalances = [900000000]; f.tx.meta.postBalances = [990000000];
  const first = await verifyRewardTransaction(f.args);
  assert.equal(first.distributions[0].receipt.amountLamports, '9000');
  const original = f.connection.getMultipleAccountsInfoAndContext;
  f.connection.getMultipleAccountsInfoAndContext = async (...args) => ({ ...await original(...args), context: { slot: 800 } });
  assert.equal((await verifyRewardTransaction(f.args)).distributions[0].evidenceHash, first.distributions[0].evidenceHash);
});

test('caught failed distribution CPI cannot credit even with successful nested transfers and an event', async () => {
  const f = await rewardFixture({ nested: true });
  f.refreshLogs(['1/0']);
  assert.equal((await verifyRewardTransaction(f.args)).distributions.length, 0);
  const ancestor = await rewardFixture({ nested: true }); ancestor.refreshLogs(['1']);
  await assert.rejects(verifyRewardTransaction(ancestor.args), /INCOMPLETE_RUNTIME_TRACE/);
});

test('failed transactions never credit and prelaunch or mismatched transaction identity is rejected', async () => {
  const f = await rewardFixture(); f.tx.meta.err = { InstructionError: [1,'Custom'] };
  assert.equal((await verifyRewardTransaction(f.args)).outcome, 'failed');
  await assert.rejects(verifyRewardTransaction({ ...f.args, expectedSlot: '99' }), /PRELAUNCH_RECEIPT/);
  await assert.rejects(verifyRewardTransaction({ ...f.args, signature: f.args.launchSignature }), /PRELAUNCH_RECEIPT/);
  await assert.rejects(verifyRewardTransaction({ ...f.args, expectedSlot: '201' }), /FINALIZED_HISTORY_UNAVAILABLE/);
});

const corruptions = [
  ['missing inner metadata', f => { f.tx.meta.innerInstructions = null; }, /INNER_HISTORY_REQUIRED/],
  ['missing depth', f => { f.tx.meta.innerInstructions[0].instructions[0].stackHeight = null; }, /INVOCATION_DEPTH_REQUIRED/],
  ['missing logs', f => { f.tx.meta.logMessages = null; }, /RUNTIME_TRACE_REQUIRED/],
  ['truncated logs', f => { f.tx.meta.logMessages.pop(); }, /INCOMPLETE_RUNTIME_TRACE/],
  ['spoofed runtime log', f => { f.tx.meta.logMessages[0] = 'Program log: '+f.tx.meta.logMessages[0]; }, /RUNTIME_TRACE_MISMATCH/],
  ['embedded newlines', f => { f.tx.meta.logMessages = ['Program log: '+f.tx.meta.logMessages.join('\n')]; }, /RUNTIME_TRACE_REQUIRED|INCOMPLETE_RUNTIME_TRACE/],
  ['missing transfer', f => { f.tx.meta.innerInstructions[0].instructions.splice(1,1); f.refreshLogs(); }, /DISTRIBUTION_TOTAL_MISMATCH/],
  ['wrong transfer amount', f => { const ix=f.tx.meta.innerInstructions[0].instructions[1], data=Buffer.from(bs58.decode(ix.data)); data.writeBigUInt64LE(20000n,4); ix.data=bs58.encode(data); }, /DISTRIBUTION_TOTAL_MISMATCH/],
  ['unrelated event only', f => { const ix=f.tx.meta.innerInstructions[0].instructions[2], data=Buffer.from(bs58.decode(ix.data)); data[8]^=1; ix.data=bs58.encode(data); }, /DISTRIBUTION_EVENT_REQUIRED/],
  ['event with trailing bytes', f => { const ix=f.tx.meta.innerInstructions[0].instructions[2]; ix.data=bs58.encode(Buffer.concat([bs58.decode(ix.data),Buffer.from([1])])); }, /NONCANONICAL_DISTRIBUTION_EVENT/],
  ['wrong event mint', f => { const ix=f.tx.meta.innerInstructions[0].instructions[2], data=Buffer.from(bs58.decode(ix.data)); key(publicKey('wrong-mint')).toBuffer().copy(data,24); ix.data=bs58.encode(data); }, /DISTRIBUTION_EVENT_MISMATCH/],
  ['wrong split', f => { const ix=f.tx.meta.innerInstructions[0].instructions[2], data=Buffer.from(bs58.decode(ix.data)); data.writeUInt16LE(2000,188); ix.data=bs58.encode(data); }, /DISTRIBUTION_SHARE_MISMATCH/],
];
for (const [name, corrupt, pattern] of corruptions) test(`receipt refuses ${name}`, async () => {
  const f = await rewardFixture(); corrupt(f); await assert.rejects(verifyRewardTransaction(f.args), pattern);
});

test('upgraded program or unlocked config prevents receipt acceptance', async () => {
  const f = await rewardFixture(); f.snapshot.accounts[1].data[63] ^= 1;
  await assert.rejects(verifyRewardTransaction(f.args), /PROGRAM_DEPLOYMENT_CHANGED/);
  const g = await rewardFixture(); g.snapshot.objects.config.adminRevoked = false;
  g.snapshot.state[1].data = await pump.getPumpFeeProgram(null).coder.accounts.encode('sharingConfig',g.snapshot.objects.config);
  await assert.rejects(verifyRewardTransaction(g.args), /SHARING_ADMIN_NOT_REVOKED/);
});

test('historical lookup account substitution cannot be used to credit another recipient', async () => {
  const f = await rewardFixture({ useLookup: true });
  const index = f.tx.meta.loadedAddresses.writable.findIndex(k => k.equals(key(f.policy.workerAddress)));
  assert.ok(index >= 0); f.tx.meta.loadedAddresses.writable[index] = key(publicKey('attacker'));
  await assert.rejects(verifyRewardTransaction(f.args), /DISTRIBUTION_INSTRUCTION_MISMATCH/);
});

test('zero distributions preserve evidence without a credit; integer residual is not allocated', async () => {
  const f = await rewardFixture({ amount: 0n, treasury: 0n });
  const proof = (await verifyRewardTransaction(f.args)).distributions[0];
  assert.equal(proof.receipt, null); assert.equal(proof.evidence.paidLamports, '0');
  const g = await rewardFixture({ amount: 9n, treasury: 1n });
  const ix = g.tx.meta.innerInstructions[0].instructions[2], data = Buffer.from(bs58.decode(ix.data));
  // Last fields are distributed:u64 and quote_mint:pubkey.
  data.writeBigUInt64LE(11n,data.length-40); ix.data = bs58.encode(data);
  const remainder = (await verifyRewardTransaction(g.args)).distributions[0];
  assert.equal(remainder.receipt.amountLamports, '9'); assert.equal(remainder.evidence.residualLamports, '1');
});

test('receipt lamports beyond Number precision remain exact integers', async () => {
  const unit=9007199254740993n, f=await rewardFixture({ amount: unit*9n,treasury: unit });
  const proof=(await verifyRewardTransaction(f.args)).distributions[0];
  assert.equal(proof.receipt.amountLamports,(unit*9n).toString());
  assert.equal(proof.evidence.treasuryLamports,unit.toString());
});

test('fully burned supply does not strand remaining payouts; a new launch still requires positive supply', async () => {
  const f=await rewardFixture(); f.snapshot.state[0].data.writeBigUInt64LE(0n,36);
  assert.equal((await verifyRewardTransaction(f.args)).distributions[0].receipt.amountLamports,'9000');
  assert.throws(() => assertLockedAccounts({ ...f.snapshot.objects,mintState: { ...f.snapshot.objects.mintState,supply: 0n } }),/INVALID_MINT_AUTHORITY_OR_SUPPLY/);
});

async function collectionFixture(graduated) {
  const f = await launchFixture(), snapshot = await lockSnapshot(f, graduated);
  const common = { mint: key(f.intent.sourceMint), payer: key(f.policy.workerAddress), quoteMint: spl.NATIVE_MINT, quoteTokenProgram: spl.TOKEN_PROGRAM_ID };
  const config = pump.feeSharingConfigPda(common.mint);
  const ixs = [await pump.PUMP_SDK.sweepCreatorFeeInstruction({ ...common, creator: config }),
    await pump.PUMP_SDK.sweepPoolCreatorFeeInstruction({ ...common, coinCreator: config }), await pump.PUMP_SDK.transferCreatorFeesToPumpV2(common),
    await pump.PUMP_SDK.distributeCreatorFees({ mint: common.mint, sharingConfig: snapshot.objects.config, sharingConfigAddress: config })];
  const table = lookupTable([...new Set(ixs.flatMap(ix => ix.keys.filter(k => !k.isSigner).map(k => k.pubkey.toBase58())))]);
  const connection = { ...snapshot.connection,
    getLatestBlockhashAndContext: async () => ({ context: { slot: 90 }, value: { blockhash, lastValidBlockHeight: 900 } }),
    getMultipleAccountsInfoAndContext: async keys => keys.length === 1 ? { context: { slot: 100 },value: [lookupInfo(table)] } : snapshot.connection.getMultipleAccountsInfoAndContext(keys),
    simulateTransaction: async () => ({ context: { slot: 101 },value: { err: null, unitsConsumed: 300000 } }),
  };
  return { ...f, snapshot, table, connection, args: { ...f, connection, programPins: snapshot.pins, lookupAddresses: [table.key.toBase58()] } };
}
for (const graduated of [false,true]) test(`collection sweeps even zero-valued buckets, graduated=${graduated}`, async () => {
  const f = await collectionFixture(graduated), prepared = await prepareFeeCollection(f.args);
  assert.equal(prepared.sweepCount, graduated ? 2 : 1); assert.equal(prepared.activationEnabled, false);
  assert.equal(prepared.transaction.message.compiledInstructions.length, graduated ? 6 : 4);
  assert.ok(prepared.transactionBytes <= 1232); assert.ok(prepared.transaction.signatures.every(s => s.every(b => b === 0)));
  const decoded = web3.TransactionMessage.decompile(prepared.transaction.message,{ addressLookupTableAccounts: [f.table] });
  assert.deepEqual(decoded.instructions.slice(2).map(ix => ix.programId.toBase58()), graduated ? [pump.PUMP_PROGRAM_ID,pump.PUMP_AMM_PROGRAM_ID,pump.PUMP_AMM_PROGRAM_ID,pump.PUMP_PROGRAM_ID].map(k => k.toBase58()) : [pump.PUMP_PROGRAM_ID,pump.PUMP_PROGRAM_ID].map(k => k.toBase58()));
});
test('collection rejects excessive priority fees, failed simulation and migration gaps', async () => {
  const f = await collectionFixture(false);
  await assert.rejects(prepareFeeCollection({ ...f.args, priorityMicroLamports: '999999999' }), /PRIORITY_FEE_LIMIT/);
  f.connection.simulateTransaction = async () => ({ context: { slot: 101 },value: { err: {},unitsConsumed: 1 } });
  await assert.rejects(prepareFeeCollection(f.args), /COLLECTION_SIMULATION_FAILED/);
  const g = await collectionFixture(true); g.snapshot.state[3] = null;
  await assert.rejects(prepareFeeCollection(g.args), /MIGRATION_IN_PROGRESS/);
});
