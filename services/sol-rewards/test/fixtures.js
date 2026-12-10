import { createHash } from 'node:crypto';
import { PublicKey } from '@solana/web3.js';
import { draftPolicy } from '../../../base44/shared/solRewards/policy.js';
export const publicKey = label => new PublicKey(createHash('sha256').update(label).digest()).toBase58();
// Public-only, synthetic addresses. No keypair or live launch is created.
export const mint = index => publicKey(`fixture-mint-${index}`).slice(0, -4) + 'BULL';
export function completePolicy() {
  return { ...draftPolicy(), workerAddress: publicKey('worker'), officialMint: publicKey('official'),
    operatingSeedLamports: '100000000', operatingFloorLamports: '10000000',
    maximumCycleSpendLamports: '1000000000', maximumDailySpendLamports: '10000000000',
    maximumPriorityFeeLamports: '100000', maximumSlippageBps: 100, maximumPriceImpactBps: 100 };
}
export function receipt(sourceMint, policyHash, index = 0, amount = '9000') {
  // 64 leading base58 zero bytes form a valid synthetic signature; the path
  // distinguishes fixtures. They are never passed to a chain verifier.
  return { cluster: 'mainnet-beta', sourceMint, policyHash, signature: '1'.repeat(64),
    instructionPath: `1/${index}`, recipient: completePolicy().workerAddress,
    amountLamports: amount, slot: '900000000', commitment: 'finalized', evidenceHash: 'a'.repeat(64) };
}
