import test from 'node:test';
import assert from 'node:assert/strict';
import { launchFixture, lockedObjects, lockSnapshot, key, web3, spl, programFixtures, fixtureTable, blockhash } from './launch-fixtures.js';
import { publicKey } from './fixtures.js';
import { assertLockedAccounts, readLockedState, verifyFinalizedLaunch } from '../src/lock-proof.js';
import { verifyProgramPins } from '../src/program-pins.js';
import { buildAtomicLaunch, MAINNET_GENESIS } from '../src/launch.js';

test('decoded locked state accepts both curve and canonical graduated SOL pool', async () => {
  const f = await launchFixture();
  for (const graduated of [false, true]) {
    const s = await lockSnapshot(f, graduated);
    const result = await readLockedState(s.connection, { ...f, minimumSlot: 90, programPins: s.pins });
    assert.equal(result.graduated, graduated); assert.equal(result.observedSlot, '100'); assert.match(result.stateHash, /^[a-f0-9]{64}$/);
    const normalized = lockedObjects(f, graduated); normalized.curve.quoteMint = spl.NATIVE_MINT; assertLockedAccounts(normalized);
  }
});

test('revocation, config identity/version/status and both exact shares are mandatory', async () => {
  const f = await launchFixture();
  for (const patch of [{ adminRevoked: false }, { mint: key(publicKey('wrong')) }, { version: 1 }, { version: 3 }, { status: { paused: {} } },
    { shareholders: [{ address: key(f.policy.treasuryAddress), shareBps: 10000 }] }, { shareholders: [{ address: key(f.policy.treasuryAddress), shareBps: 1500 }, { address: key(f.policy.workerAddress), shareBps: 8500 }] },
    { shareholders: [{ address: key(f.policy.workerAddress), shareBps: 1000 }, { address: key(f.policy.workerAddress), shareBps: 9000 }] }]) {
    const objects = lockedObjects(f); Object.assign(objects.config, patch); assert.throws(() => assertLockedAccounts(objects));
  }
  // A nonzero former admin is normal after revocation; the revoked flag governs.
  const valid = lockedObjects(f); assert.ok(!valid.config.admin.equals(web3.PublicKey.default)); assertLockedAccounts(valid);
});

test('wrong creator/quote/mode/depth, mint authority and migration inconsistency fail closed', async () => {
  const f = await launchFixture();
  for (const patch of [{ creator: key(publicKey('wrong')) }, { quoteMint: key(publicKey('non-sol')) }, { isMayhemMode: true }, { isHolderReward: true }, { isCashbackCoin: true }, { isHolderReward: undefined }, { depth: 1 }, { complete: true }]) {
    const objects = lockedObjects(f); Object.assign(objects.curve, patch); assert.throws(() => assertLockedAccounts(objects));
  }
  for (const patch of [{ decimals: 9 }, { mintAuthority: key(publicKey('authority')) }, { freezeAuthority: key(publicKey('freeze')) }, { supply: 0n }, { supply: 1000000000000001n }, { isInitialized: false }]) {
    const objects = lockedObjects(f); Object.assign(objects.mintState, patch); assert.throws(() => assertLockedAccounts(objects));
  }
  for (const patch of [{ coinCreator: key(publicKey('wrong')) }, { baseMint: key(publicKey('wrong')) }, { quoteMint: key(publicKey('wrong')) }, { isHolderReward: true }]) {
    const objects = lockedObjects(f, true); Object.assign(objects.pool, patch); assert.throws(() => assertLockedAccounts(objects));
  }
});

test('single finalized snapshot rejects wrong owners, missing accounts and stale slots', async () => {
  const f = await launchFixture();
  for (let index = 0; index < 4; index++) {
    const s = await lockSnapshot(f, true); s.state[index].owner = web3.SystemProgram.programId;
    await assert.rejects(readLockedState(s.connection, { ...f, minimumSlot: 90, programPins: s.pins }), /LOCK_ACCOUNT_OWNER_MISMATCH/);
  }
  const s = await lockSnapshot(f);
  await assert.rejects(readLockedState(s.connection, { ...f, minimumSlot: 101, programPins: s.pins }), /STALE_LOCK_SNAPSHOT/);
  s.state[1] = null;
  await assert.rejects(readLockedState(s.connection, { ...f, minimumSlot: 90, programPins: s.pins }), /LOCK_ACCOUNT_OWNER_MISMATCH/);
});

test('deployment pins reject changed bytecode, slot, authority, wrong programdata and unknown programs', async () => {
  for (const change of ['bytecode', 'slot', 'authority', 'owner', 'pointer', 'id']) {
    const p = await programFixtures();
    if (change === 'bytecode') p.accounts[1].data[63] ^= 1;
    if (change === 'slot') p.accounts[1].data.writeBigUInt64LE(11n, 4);
    if (change === 'authority') p.accounts[1].data[13] ^= 1;
    if (change === 'owner') p.accounts[1].owner = web3.SystemProgram.programId;
    if (change === 'pointer') p.pins[0].programDataAddress = publicKey('wrong');
    if (change === 'id') p.pins[0].programId = publicKey('wrong');
    const connection = { getMultipleAccountsInfoAndContext: async () => ({ context: { slot: 100 }, value: p.accounts }) };
    await assert.rejects(verifyProgramPins(connection, p.pins, 90));
  }
});

test('finalized proof cannot be fabricated with pending/failed history or synthetic zero signatures', async () => {
  const f = await launchFixture(), tables = [await fixtureTable(f)], built = await buildAtomicLaunch({ ...f, blockhash, lookupTables: tables }), programs = await programFixtures();
  const signature = '1'.repeat(64), tx = { version: 0, slot: 100, meta: { err: null }, transaction: { message: built.transaction.message, signatures: [signature, signature] } };
  const args = { ...f, stage: built.stage, signature, messageHash: built.messageHash, lookupTables: tables, programPins: programs.pins };
  for (const history of [null, { ...tx, meta: { err: { InstructionError: [2, 'failed'] } } }, { ...tx, version: 'legacy' }]) {
    await assert.rejects(verifyFinalizedLaunch({ ...args, connection: { getGenesisHash: async () => MAINNET_GENESIS, getTransaction: async () => history } }), /LAUNCH_NOT_FINALIZED/);
  }
  await assert.rejects(verifyFinalizedLaunch({ ...args, connection: { getGenesisHash: async () => MAINNET_GENESIS, getTransaction: async () => tx } }), /INVALID_TRANSACTION_SIGNATURE/);
});
