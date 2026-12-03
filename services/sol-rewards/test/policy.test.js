import test from 'node:test';
import assert from 'node:assert/strict';
import { address, atomic, canonicalJson, sha256 } from '../../../base44/shared/solRewards/primitives.js';
import { allocationDelta, draftPolicy, entitlements, validatePolicy } from '../../../base44/shared/solRewards/policy.js';
import { completePolicy, mint } from './fixtures.js';

test('draft explicitly reports missing inputs and cannot activate', async () => {
  const result = await validatePolicy(draftPolicy());
  assert.equal(result.activationEnabled, false);
  assert.ok(result.missing.includes('officialMint') && result.missing.includes('workerAddress'));
  await assert.rejects(validatePolicy(draftPolicy(), { requireReady: true }), /POLICY_INCOMPLETE/);
  await assert.rejects(validatePolicy({ ...completePolicy(), activationEnabled: true }), /ACTIVATION_NOT_IMPLEMENTED/);
  const valid = await validatePolicy(completePolicy(), { requireReady: true });
  assert.ok(Object.isFrozen(valid.policy));
  assert.equal(valid.configurationComplete, true);
});

test('unknown fields, old official mint and modified economic policy are rejected', async () => {
  const mutations = [p => { p.privateKey = 'not-accepted'; }, p => { p.creatorRewardSharesBps.treasury = 1500; },
    p => { p.workerAllocationWeights.officialBuyAndBurn = 15 / 100; }, p => { p.quoteMint = p.officialMint; },
    p => { p.holderRewards = true; }, p => { p.mintSuffix = 'bull'; }, p => { p.workerAddress = p.treasuryAddress; },
    p => { p.officialMint = '49PU6ENTpYc3zkhgCruzCSBzgVAdix5muP2oVzRGpump'; }, p => { p.maximumSlippageBps = 10000; },
    p => { p.maximumDailySpendLamports = '1'; }, p => { p.maximumPriorityFeeLamports = 1000; },
    p => { p.maximumCycleSpendLamports = '18446744073709551616'; }, p => { p.workerAddress = p.officialMint; }];
  for (const mutate of mutations) { const policy = completePolicy(); mutate(policy); await assert.rejects(validatePolicy(policy)); }
});

test('policy hash is deterministic, key-order independent and binds targets and limits', async () => {
  const policy = completePolicy(), a = await validatePolicy(policy);
  const b = await validatePolicy(Object.fromEntries(Object.entries(policy).reverse()));
  assert.equal(a.policyHash, b.policyHash);
  assert.equal(a.policyHash, await sha256(canonicalJson(policy)));
  const c = await validatePolicy({ ...policy, maximumSlippageBps: 101 });
  assert.notEqual(a.policyHash, c.policyHash);
});

test('atomic amounts reject float, unsafe number, exponent, negative and overflow', () => {
  for (const value of [1, 9007199254740992, '-1', '1.0', '1e9', '01', ' 1', '9'.repeat(79)]) assert.throws(() => atomic(value));
  assert.equal(atomic('90071992547409930001'), 90071992547409930001n);
  address(mint(1)); assert.throws(() => address(mint(1).slice(0, -4) + 'bull'));
});

test('one SOL worker credit is divided by 90, not by 100', () => {
  assert.deepEqual(entitlements('900000000'), { official: '150000000', child: '740000000', operations: '10000000', dust: '0' });
});

test('10,000 tiny receipts conserve lamports and match a single cumulative allocation', () => {
  let total = '0'; const credited = { official: 0n, child: 0n, operations: 0n };
  for (let i = 0; i < 10000; i++) {
    const delta = allocationDelta(total, '1'); total = delta.total;
    for (const key of Object.keys(credited)) { assert.ok(BigInt(delta[key]) >= 0n); credited[key] += BigInt(delta[key]); }
    assert.equal(Object.values(credited).reduce((a, b) => a + b, 0n) + BigInt(delta.dust), BigInt(total));
  }
  const expected = entitlements(total);
  for (const key of Object.keys(credited)) assert.equal(credited[key].toString(), expected[key]);
});
