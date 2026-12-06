import test from 'node:test';
import assert from 'node:assert/strict';
import { createPrivateKey, sign } from 'node:crypto';
import { launchFixture, fixtureTable, lookupTable, lookupInfo, programFixtures, web3, key, blockhash, info, BN } from './launch-fixtures.js';
import { publicKey } from './fixtures.js';
import { pump } from '../src/pump-adapter.js';
import { buildAtomicLaunch, launchInstructions, lookupAddressesFor, validateLaunchTransaction, verifyTransactionSignatures, verifyWalletAuthorization, readVerifiedLookupTables, prepareAtomicLaunch, MAINNET_GENESIS } from '../src/launch.js';
import { validateLaunchIntent, walletIntentMessage } from '../../../base44/shared/solRewards/launchIntent.js';
const { Keypair, TransactionMessage, VersionedTransaction, SystemProgram } = web3;
const buy = () => ({ quoteLamports: '100000000', minimumTokens: '1000', feeRecipient: publicKey('fee'), buybackFeeRecipient: publicKey('buyback') });
const compile = (f, ixs, tables) => new VersionedTransaction(new TransactionMessage({ payerKey: key(f.intent.walletAddress), recentBlockhash: blockhash, instructions: ixs }).compileToV0Message(tables));

test('actual pinned SDK creates SOL then locks exact recipients; it never emits create-only fallback', async () => {
  const f = await launchFixture(), tables = [await fixtureTable(f, { stable: true })];
  const p = await buildAtomicLaunch({ ...f, blockhash, lookupTables: tables });
  assert.equal(p.stage, 'create_lock'); assert.ok(p.transactionBytes <= 1232);
  const ixs = TransactionMessage.decompile(p.transaction.message, { addressLookupTableAccounts: tables }).instructions;
  assert.equal(ixs.length, 5);
  const create = pump.getPumpProgram(null).coder.instruction.decode(ixs[2].data);
  assert.equal(create.name, 'createV2');
  assert.equal(create.data.isMayhemMode, false); assert.equal(create.data.isHolderReward[0], false); assert.equal(create.data.isCashbackEnabled[0], false);
  const shares = pump.getPumpFeeProgram(null).coder.instruction.decode(ixs[4].data);
  assert.deepEqual(shares.data.shareholders.map(s => [s.address.toBase58(), s.shareBps]), [[f.policy.treasuryAddress, 1000], [f.policy.workerAddress, 9000]]);
  assert.equal(await validateLaunchTransaction({ ...f, ...p, lookupTables: tables }), p.messageHash);
  await assert.rejects(buildAtomicLaunch({ ...f, blockhash }), /LOOKUP_TABLE_REQUIRED/);
});

test('size bound retains create+lock; combined first buy is used only when it fits', async () => {
  const f = await launchFixture({ firstBuy: buy(), name: 'x'.repeat(32), symbol: 'B'.repeat(10), metadataUri: 'https://example.invalid/' + 'x'.repeat(176) });
  const stable = await fixtureTable(f, { stable: true });
  const fallback = await buildAtomicLaunch({ ...f, blockhash, lookupTables: [stable] });
  assert.equal(fallback.stage, 'create_lock'); assert.equal(fallback.firstBuyDeferred, true); assert.ok(fallback.transactionBytes <= 1232);
  const instructions = await launchInstructions(f.intent, f.policy, 'create_lock_buy');
  const full = lookupTable(lookupAddressesFor(instructions));
  const combined = await buildAtomicLaunch({ ...f, blockhash, lookupTables: [full] });
  assert.equal(combined.stage, 'create_lock_buy'); assert.equal(combined.firstBuyDeferred, false); assert.ok(combined.transactionBytes <= 1232);
  const decoded = TransactionMessage.decompile(combined.transaction.message, { addressLookupTableAccounts: [full] }).instructions;
  assert.equal(decoded.length, 7);
  const buyInstruction = decoded[6];
  assert.ok(buyInstruction.keys.some(k => k.pubkey.equals(pump.creatorVaultPda(pump.feeSharingConfigPda(key(f.intent.sourceMint))))));
  await assert.rejects(validateLaunchTransaction({ ...f, transaction: fallback.transaction, stage: 'create_lock_buy', lookupTables: [stable] }), /UNAPPROVED_LAUNCH_MESSAGE/);
});

test('reconstructed message rejects omission, reordering, recipients, flags, extra transfers and modified hashes', async () => {
  const f = await launchFixture(), tables = [await fixtureTable(f)];
  const instructions = await launchInstructions(f.intent, f.policy);
  for (const indexes of [[0,1,2], [0,1,2,4,3], [0,1,3,2,4]]) {
    const tx = compile(f, indexes.map(i => instructions[i]), tables);
    await assert.rejects(validateLaunchTransaction({ ...f, transaction: tx, stage: 'create_lock', lookupTables: tables }));
  }
  const wrong = await pump.PUMP_SDK.updateFeeSharesV2({ authority: key(f.intent.walletAddress), mint: key(f.intent.sourceMint), currentShareholders: [key(f.intent.walletAddress)], newShareholders: [{ address: key(f.policy.workerAddress), shareBps: 10000 }] });
  for (const ixs of [[...instructions.slice(0,4), wrong], [...instructions, SystemProgram.transfer({ fromPubkey: key(f.intent.walletAddress), toPubkey: key(f.policy.workerAddress), lamports: 1 })]]) {
    await assert.rejects(validateLaunchTransaction({ ...f, transaction: compile(f, ixs, tables), stage: 'create_lock', lookupTables: tables }));
  }
  const p = await buildAtomicLaunch({ ...f, blockhash, lookupTables: tables });
  await assert.rejects(validateLaunchTransaction({ ...f, ...p, lookupTables: tables, expectedMessageHash: 'a'.repeat(64) }), /MESSAGE_HASH_MISMATCH/);
  p.transaction.message.header.numReadonlySignedAccounts = 1;
  await assert.rejects(validateLaunchTransaction({ ...f, ...p, lookupTables: tables }), /INVALID_LAUNCH_SIGNERS/);
});

test('intent rejects wrong policy/suffix, unsafe metadata, fractional/oversized amounts and priority fees', async () => {
  const f = await launchFixture();
  for (const patch of [{ sourceMint: publicKey('no-suffix') }, { policyHash: 'a'.repeat(64) }, { name: 'é'.repeat(17) }, { metadataUri: 'http://example.invalid/meta' }, { metadataUri: 'https://user:secret@example.invalid/meta' }, { computeUnits: 1400001 }, { priorityMicroLamports: '999999999' }, { firstBuy: { ...buy(), quoteLamports: '1000000001' } }, { firstBuy: { ...buy(), minimumTokens: '1.1' } }, { extra: 'unapproved' }]) {
    await assert.rejects(validateLaunchIntent({ ...f.intent, ...patch }, f.policy));
  }
});

test('wallet authorization binds exact intent, actor, nonce and expiry', async () => {
  const wallet = Keypair.generate(), f = await launchFixture({ walletAddress: wallet.publicKey.toBase58() });
  const challenge = { challengeId: crypto.randomUUID(), actorRef: 'a'.repeat(64), issuedAt: 1000, expiresAt: 2000 };
  const message = await walletIntentMessage(f.intent, f.policy, challenge);
  const privateKey = createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.from(wallet.secretKey.slice(0,32))]), format: 'der', type: 'pkcs8' });
  const signature = sign(null, Buffer.from(message), privateKey);
  const proof = await verifyWalletAuthorization(f.intent, f.policy, challenge, signature, challenge.actorRef, 1500);
  assert.match(proof.authorizationHash, /^[a-f0-9]{64}$/);
  for (const [intent, c, actor, now] of [[{ ...f.intent, name: 'different' }, challenge, challenge.actorRef, 1500], [f.intent, { ...challenge, challengeId: crypto.randomUUID() }, challenge.actorRef, 1500], [f.intent, challenge, 'b'.repeat(64), 1500], [f.intent, challenge, challenge.actorRef, 2000]]) {
    await assert.rejects(verifyWalletAuthorization(intent, f.policy, c, signature, actor, now));
  }
});

test('signature verification rejects missing/invalid signatures and preserves two real signers', async () => {
  const payer = Keypair.generate(), second = Keypair.generate();
  const transaction = new VersionedTransaction(new TransactionMessage({ payerKey: payer.publicKey, recentBlockhash: blockhash, instructions: [SystemProgram.transfer({ fromPubkey: second.publicKey, toPubkey: payer.publicKey, lamports: 1 })] }).compileToV0Message());
  await assert.rejects(verifyTransactionSignatures(transaction), /INVALID_TRANSACTION_SIGNATURE/);
  transaction.sign([second]); const retained = transaction.signatures[1].slice();
  await verifyTransactionSignatures(transaction, { requireAll: false });
  await assert.rejects(verifyTransactionSignatures(transaction), /INVALID_TRANSACTION_SIGNATURE/);
  transaction.sign([payer]); assert.deepEqual(transaction.signatures[1], retained); await verifyTransactionSignatures(transaction);
  transaction.message.recentBlockhash = publicKey('tampered-blockhash');
  await assert.rejects(verifyTransactionSignatures(transaction), /INVALID_TRANSACTION_SIGNATURE/);
});

test('lookup loading verifies owner/frozen/active/warm state and preserves real indices', async () => {
  const addresses = ['padding', 'one', 'two'].map(publicKey), table = lookupTable(addresses);
  const connection = { getMultipleAccountsInfoAndContext: async () => ({ context: { slot: 100 }, value: [lookupInfo(table)] }) };
  const [loaded] = await readVerifiedLookupTables(connection, [table.key.toBase58()], 90);
  assert.deepEqual(loaded.state.addresses.map(k => k.toBase58()), addresses);
  for (const state of [{ authority: key(publicKey('authority')) }, { deactivationSlot: 99n }, { lastExtendedSlot: 100 }]) {
    const bad = lookupTable(addresses, state);
    await assert.rejects(readVerifiedLookupTables({ getMultipleAccountsInfoAndContext: async () => ({ context: { slot: 100 }, value: [lookupInfo(bad)] }) }, [bad.key.toBase58()], 90), /UNUSABLE_LOOKUP_TABLE/);
  }
  await assert.rejects(readVerifiedLookupTables({ getMultipleAccountsInfoAndContext: async () => ({ context: { slot: 89 }, value: [lookupInfo(table)] }) }, [table.key.toBase58()], 90), /STALE_LOOKUP_SNAPSHOT/);
  await assert.rejects(readVerifiedLookupTables({ getMultipleAccountsInfoAndContext: async () => ({ context: { slot: 100 }, value: [info(SystemProgram.programId, lookupInfo(table).data)] }) }, [table.key.toBase58()], 90), /INVALID_LOOKUP_OWNER/);
});

test('preparation requires pinned program state and successful simulation; unavailable simulation never passes', async () => {
  const f = await launchFixture(), table = await fixtureTable(f), programs = await programFixtures();
  const connection = { getGenesisHash: async () => MAINNET_GENESIS, getLatestBlockhashAndContext: async () => ({ context: { slot: 90 }, value: { blockhash, lastValidBlockHeight: 500 } }),
    getMultipleAccountsInfoAndContext: async keys => ({ context: { slot: 100 }, value: keys.length === 11 ? [...programs.accounts, null,null,null,null,null] : [lookupInfo(table)] }),
    simulateTransaction: async () => ({ context: { slot: 101 }, value: { err: null, unitsConsumed: 250000 } }) };
  const input = { ...f, connection, lookupAddresses: [table.key.toBase58()], programPins: programs.pins };
  const result = await prepareAtomicLaunch(input);
  assert.equal(result.activationEnabled, false); assert.equal(result.simulationSlot, 101); assert.match(result.deploymentHash, /^[a-f0-9]{64}$/);
  await assert.rejects(prepareAtomicLaunch({ ...input, programPins: [] }), /PROGRAM_PINS_REQUIRED/);
  await assert.rejects(prepareAtomicLaunch({ ...input, connection: { ...connection, getGenesisHash: async () => 'devnet' } }), /WRONG_CLUSTER/);
  for (const value of [{ err: { InstructionError: [2, 'Custom'] }, unitsConsumed: 100 }, { err: null, unitsConsumed: 600001 }, { err: null, unitsConsumed: 0 }]) {
    await assert.rejects(prepareAtomicLaunch({ ...input, connection: { ...connection, simulateTransaction: async () => ({ context: { slot: 101 }, value }) } }), /LAUNCH_SIMULATION_FAILED/);
  }
  await assert.rejects(prepareAtomicLaunch({ ...input, connection: { ...connection, simulateTransaction: async () => { throw new Error('RPC_UNAVAILABLE'); } } }), /RPC_UNAVAILABLE/);
});

test('first buy uses only live nonzero protocol fee recipients, distinct from the official-coin allocation', async () => {
  const f = await launchFixture({ firstBuy: buy() }), table = await fixtureTable(f), programs = await programFixtures();
  const program = pump.getPumpProgram(null);
  const zero = type => typeof type === 'object' && type.array ? Array.from({ length: type.array[1] }, () => zero(type.array[0])) : type === 'pubkey' ? web3.PublicKey.default : type === 'bool' ? false : type === 'u8' ? 0 : new BN(0);
  const global = Object.fromEntries(program.idl.types.find(t => t.name === 'global').type.fields.map(field => [field.name, zero(field.type)]));
  global.feeRecipient = key(f.intent.firstBuy.feeRecipient); global.buybackFeeRecipients[0] = key(f.intent.firstBuy.buybackFeeRecipient);
  // Anchor's convenience encoder allocates 1000 bytes; Global is larger.
  const layout = program.coder.accounts.accountLayouts.get('global');
  const encoded = Buffer.alloc(4096); const length = layout.layout.encode(global, encoded);
  const globalInfo = info(pump.PUMP_PROGRAM_ID, Buffer.concat([Buffer.from(layout.discriminator), encoded.subarray(0, length)]));
  const connection = { getGenesisHash: async () => MAINNET_GENESIS, getLatestBlockhashAndContext: async () => ({ context: { slot: 90 }, value: { blockhash, lastValidBlockHeight: 500 } }),
    getMultipleAccountsInfoAndContext: async keys => ({ context: { slot: 100 }, value: keys.length === 11 ? [...programs.accounts, globalInfo,null,null,null,null] : [lookupInfo(table)] }),
    simulateTransaction: async () => ({ context: { slot: 101 }, value: { err: null, unitsConsumed: 250000 } }) };
  const args = { ...f, connection, lookupAddresses: [table.key.toBase58()], programPins: programs.pins };
  assert.ok((await prepareAtomicLaunch(args)).transactionBytes <= 1232);
  for (const patch of [{ feeRecipient: publicKey('arbitrary-fee') }, { buybackFeeRecipient: f.policy.officialMint }, { buybackFeeRecipient: web3.PublicKey.default.toBase58() }]) {
    await assert.rejects(prepareAtomicLaunch({ ...args, intent: { ...f.intent, firstBuy: { ...f.intent.firstBuy, ...patch } } }), /INVALID_PROTOCOL_FEE_RECIPIENT/);
  }
  globalInfo.owner = web3.SystemProgram.programId;
  await assert.rejects(prepareAtomicLaunch(args), /INVALID_GLOBAL_OWNER/);
});
