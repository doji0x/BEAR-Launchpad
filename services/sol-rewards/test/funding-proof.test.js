import test from 'node:test';
import assert from 'node:assert/strict';
import bs58 from 'bs58';
import { verifyRewardTransaction } from '../src/reward-proof.js';
import { fundingFixture } from './funding-fixtures.js';
import { rewardFixture } from './reward-fixtures.js';
const assessment=async f => (await verifyRewardTransaction(f.args)).fundingAssessments[0].evidence;

test('curve creator sweep qualifies only its 90% worker share; unrelated opening funds remain held',async () => {
  const f=await fundingFixture({ curveFee: 10000n,donation: 50000n }),e=await assessment(f);
  assert.equal(e.qualifiedWorkerLamports,'9000'); assert.equal(e.heldWorkerLamports,'45000'); assert.equal(e.curveFeeLamports,'10000');
  assert.equal(e.spendable,false); assert.equal(e.reason,'ATOMIC_CREATOR_SWEEPS');
});
test('pool creator sweep subtracts all unclassified opening lamports and external account funding from its forward',async () => {
  const f=await fundingFixture({ graduated: true,curveFee: 10000n,poolFee: 10000n,forwarded: 10000n,openingAuthority: 200,openingAta: 300,externalFunding: 400n,donation: 5000n });
  const e=await assessment(f);
  assert.equal(e.poolFeeLowerBoundLamports,'9100'); assert.equal(e.qualifiedWorkerLamports,'17190'); assert.equal(e.heldWorkerLamports,'5310');
  assert.equal(e.detail.poolBound.externalFundingLamports,'400');
});
test('unknown pool balances can withhold the entire pool contribution without crediting deposits or rent',async () => {
  const f=await fundingFixture({ graduated: true,curveFee: 10000n,poolFee: 10000n,forwarded: 10000n,openingAuthority: 10000,openingAta: 2039280 });
  const e=await assessment(f); assert.equal(e.poolFeeLowerBoundLamports,'0'); assert.equal(e.qualifiedWorkerLamports,'9000'); assert.equal(e.heldWorkerLamports,'9000');
});
test('standalone or nested payouts remain observed but receive no funding certificate',async () => {
  for (const nested of [false,true]) { const e=await assessment(await rewardFixture({ nested })); assert.equal(e.qualifiedWorkerLamports,'0'); assert.equal(e.heldWorkerLamports,'9000'); }
});
test('one-lamport fees remain held until qualification arithmetic can assign a worker lamport',async () => {
  const e=await assessment(await fundingFixture({ curveFee: 1n })); assert.equal(e.qualifiedWorkerLamports,'0'); assert.equal(e.heldWorkerLamports,'1');
});
const invalid=[
  ['intervening creator-vault outflow',f => { const sweep=f.tx.meta.innerInstructions[0],payout=f.tx.meta.innerInstructions.at(-1),n=structuredClone(payout.instructions[0]); n.accounts[1]=0; sweep.instructions.unshift(n); f.refreshLogs(); }],
  ['protocol fee bucket',f => { const n=f.tx.meta.innerInstructions[0].instructions[0],d=Buffer.from(bs58.decode(n.data)); d[d.length-1]=0; n.data=bs58.encode(d); }],
  ['wrong sweep source mint',f => { const n=f.tx.meta.innerInstructions[0].instructions[0],d=Buffer.from(bs58.decode(n.data)); d[24]^=1; n.data=bs58.encode(d); }],
  ['sweep event exceeding payout',f => { const n=f.tx.meta.innerInstructions[0].instructions[0],d=Buffer.from(bs58.decode(n.data)); d.writeBigUInt64LE(100000000n,d.length-9); n.data=bs58.encode(d); }],
];
for (const [name,mutate] of invalid) test(`${name} cannot qualify fees or erase the valid payout`,async () => {
  const f=await fundingFixture(); mutate(f); const v=await verifyRewardTransaction(f.args);
  assert.equal(v.distributions[0].receipt.amountLamports,'9000'); assert.equal(v.fundingAssessments[0].evidence.qualifiedWorkerLamports,'0');
});
test('pool token transfer must equal the creator bucket event, and rounded RPC balances cannot be used',async () => {
  const f=await fundingFixture({ graduated: true,poolFee: 10000n });
  const n=f.tx.meta.innerInstructions[1].instructions[0],d=Buffer.from(bs58.decode(n.data)); d.writeBigUInt64LE(9999n,1); n.data=bs58.encode(d);
  assert.equal((await assessment(f)).qualifiedWorkerLamports,'0');
  const g=await fundingFixture({ graduated: true,poolFee: 10000n,openingAuthority: Number.MAX_SAFE_INTEGER+1 });
  assert.equal((await assessment(g)).qualifiedWorkerLamports,'0');
});
test('qualification hashes replay deterministically without changing the original payout evidence hash',async () => {
  const f=await fundingFixture({ graduated: true,poolFee: 10000n }),a=await verifyRewardTransaction(f.args),b=await verifyRewardTransaction(f.args);
  assert.equal(a.distributions[0].evidenceHash,b.distributions[0].evidenceHash); assert.equal(a.fundingAssessments[0].evidenceHash,b.fundingAssessments[0].evidenceHash);
  assert.equal(a.fundingAssessments[0].evidence.payoutEvidenceHash,a.distributions[0].evidenceHash);
});
