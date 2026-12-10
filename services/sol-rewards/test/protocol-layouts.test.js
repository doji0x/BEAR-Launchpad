import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { ACCOUNT_LAYOUTS, decodeCurveAccount, decodeGlobalAccount, decodePoolAccount } from '../src/protocol-layouts.js';
import { assertSdkCompatibility } from '../src/compatibility.js';
import { readLockedAccounts } from '../src/lock-proof.js';
import { launchFixture, lockSnapshot, web3, info } from './launch-fixtures.js';
import { pump } from '../src/pump-adapter.js';

test('SDK graph and IDL identities match the reviewed compatibility manifest', () => {
  const manifest = assertSdkCompatibility();
  assert.deepEqual(ACCOUNT_LAYOUTS, manifest.accountLengths);
});

test('known shorter pools retain creator identity and pass finalized lock verification', async () => {
  const f = await launchFixture();
  for (const length of ACCOUNT_LAYOUTS.pool) {
    const s = await lockSnapshot(f, true), full = s.state[3].data;
    s.state[3].data = Buffer.alloc(length); full.copy(s.state[3].data);
    const pool = decodePoolAccount(s.state[3]);
    assert.equal(pool.creatorFees.toString(), '0');
    if (length === 211) await assert.rejects(readLockedAccounts(s.connection, { ...f, minimumSlot: 90, programPins: s.pins }), /POOL_POLICY_MISMATCH/);
    else {
      const result = await readLockedAccounts(s.connection, { ...f, minimumSlot: 90, programPins: s.pins });
      assert.ok(result.pool.coinCreator.equals(s.objects.pool.coinCreator));
    }
  }
});

test('unknown layouts, nonzero reserved bytes, owner and discriminator changes fail closed', async () => {
  const s = await lockSnapshot(await launchFixture(), true), original = s.state[3];
  for (const length of [0, 8, 210, 242, 262, 286, 288, 299, 301, 512]) {
    const data = Buffer.alloc(length); original.data.copy(data);
    assert.throws(() => decodePoolAccount({ ...original, data }), /UNSUPPORTED_PROTOCOL_ACCOUNT_LAYOUT/);
  }
  const reserved = Buffer.alloc(300); original.data.copy(reserved); reserved[299] = 1;
  assert.throws(() => decodePoolAccount({ ...original, data: reserved }), /UNSUPPORTED_PROTOCOL_ACCOUNT_LAYOUT/);
  const data = Buffer.from(original.data); data[0] ^= 1;
  assert.throws(() => decodePoolAccount({ ...original, data }), /PROTOCOL_ACCOUNT_DISCRIMINATOR_MISMATCH/);
  for (const patch of [{ owner: web3.SystemProgram.programId }, { executable: true }]) assert.throws(() => decodePoolAccount({ ...original, ...patch }), /PROTOCOL_ACCOUNT_OWNER_MISMATCH/);
});

test('current curve extension preserves creation-slot tax exemption; historical fields default explicitly', async () => {
  const f = await launchFixture(), s = await lockSnapshot(f), full = Buffer.alloc(206);
  s.state[2].data.copy(full); full.writeBigUInt64LE(479573818n, 166);
  new web3.PublicKey(f.intent.walletAddress).toBuffer().copy(full, 174);
  const current = decodeCurveAccount({ ...s.state[2], data: full });
  assert.equal(current.createdAtSlot.toString(), '479573818'); assert.equal(current.taxExemptCreator.toBase58(), f.intent.walletAddress);
  for (const length of ACCOUNT_LAYOUTS.bondingCurve.filter(n => n < 206)) {
    const old = decodeCurveAccount({ ...s.state[2], data: full.subarray(0,length) });
    assert.equal(old.createdAtSlot.toString(), '0'); assert.ok(old.taxExemptCreator.equals(web3.PublicKey.default));
  }
  for (const length of [48, 100, 165, 174, 205, 207]) assert.throws(() => decodeCurveAccount({ ...s.state[2], data: Buffer.alloc(length) }), /UNSUPPORTED_PROTOCOL_ACCOUNT_LAYOUT/);
});

test('recorded mainnet Global decodes nonzero block-zero tax and minimum configurable creator fee', async () => {
  const review = JSON.parse(await readFile(new URL('../../../docs/sol-rewards/sdk-review-2026-12-09.evidence.json', import.meta.url), 'utf8'));
  const snapshot = review.mainnetGlobal;
  const data = Buffer.from(snapshot.dataBase64, 'base64');
  assert.equal(createHash('sha256').update(data).digest('hex'), snapshot.dataSha256);
  const global = decodeGlobalAccount(info(pump.PUMP_PROGRAM_ID, data));
  assert.equal(global.block0TaxBps.toString(), '100'); assert.equal(global.minConfigurableCreatorFeeBps.toString(), '30');
  for (const length of ACCOUNT_LAYOUTS.global) {
    const decoded = decodeGlobalAccount(info(pump.PUMP_PROGRAM_ID, data.subarray(0,length)));
    assert.equal(decoded.block0TaxBps.toString(), length === 1104 ? '100' : '0');
    assert.equal(decoded.minConfigurableCreatorFeeBps.toString(), length >= 1096 ? '30' : '0');
  }
  for (const length of [1044, 1089, 1097, 1103, 1105]) assert.throws(() => decodeGlobalAccount(info(pump.PUMP_PROGRAM_ID, Buffer.alloc(length))), /UNSUPPORTED_PROTOCOL_ACCOUNT_LAYOUT/);
});
