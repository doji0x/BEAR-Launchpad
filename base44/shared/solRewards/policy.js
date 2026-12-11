import { address, atomic, canonicalJson, exactKeys, freezeDeep, MAX_U64, requireValue, RewardError, sha256 } from './primitives.js';

export const TREASURY = '2VxQDDJc5TJr8axa3pnP1SzE6Mko3EcHUvLNrNhh7Nng';
export const SOL_MINT = 'So11111111111111111111111111111111111111112';
const rejectedOfficialMint = '49PU6ENTpYc3zkhgCruzCSBzgVAdix5muP2oVzRGpump';
const fixed = {
  schemaVersion: 1,
  policyId: 'bullpad-sol-creator-rewards-v1',
  cluster: 'mainnet-beta',
  quoteMint: SOL_MINT,
  treasuryAddress: TREASURY,
  creatorRewardSharesBps: { treasury: 1000, worker: 9000 },
  grossRewardAllocationBps: { treasury: 1000, officialBuyAndBurn: 1500, originatingCoinBuyAndBurn: 7400, operations: 100 },
  workerAllocationWeights: { denominator: 90, officialBuyAndBurn: 15, originatingCoinBuyAndBurn: 74, operations: 1 },
  mintSuffix: 'BULL',
  mintSuffixCaseSensitive: true,
  adminOnlyLaunch: true,
  atomicCreateAndFeeLockRequired: true,
  sharingAdminRevocationRequired: true,
  holderRewards: false,
  cashback: false,
  mayhem: false,
  creatorTradingFeeSource: 'pump-standard-sol-schedule',
  durableAuditRequiredBeforeSigning: true,
  simulationRequiredForNewSpend: true,
};
const moneyFields = ['operatingSeedLamports', 'operatingFloorLamports', 'maximumCycleSpendLamports', 'maximumDailySpendLamports', 'maximumPriorityFeeLamports'];
const bpsFields = ['maximumSlippageBps', 'maximumPriceImpactBps'];
const variableFields = ['workerAddress', 'officialMint', ...moneyFields, ...bpsFields];

export function draftPolicy() {
  return { ...structuredClone(fixed), ...Object.fromEntries(variableFields.map(key => [key, null])), activationEnabled: false };
}

// Never silently repair caller-supplied economics, targets, or modes.
export async function validatePolicy(input, { requireReady = false } = {}) {
  exactKeys(input, [...Object.keys(fixed), ...variableFields, 'activationEnabled']);
  for (const [key, expected] of Object.entries(fixed)) {
    requireValue(canonicalJson(input[key]) === canonicalJson(expected), 'POLICY_MISMATCH');
  }
  // Preserve the immutable manifest shape. Deployment signing and broadcast
  // switches live in runtime configuration, never in a caller-supplied policy.
  requireValue(input.activationEnabled === false, 'ACTIVATION_NOT_IMPLEMENTED');
  for (const field of ['workerAddress', 'officialMint']) if (input[field] !== null) address(input[field]);
  requireValue(input.workerAddress !== TREASURY && input.workerAddress !== SOL_MINT, 'INVALID_WORKER');
  requireValue(![rejectedOfficialMint, SOL_MINT, TREASURY, '11111111111111111111111111111111'].includes(input.officialMint), 'INVALID_OFFICIAL_MINT');
  requireValue(input.workerAddress !== '11111111111111111111111111111111', 'INVALID_WORKER');
  requireValue(input.workerAddress === null || input.officialMint === null || input.workerAddress !== input.officialMint, 'INVALID_WORKER');
  for (const field of moneyFields) if (input[field] !== null) atomic(input[field], { positive: true, max: MAX_U64 });
  for (const field of bpsFields) if (input[field] !== null) requireValue(Number.isInteger(input[field]) && input[field] > 0 && input[field] < 10000, 'INVALID_LIMIT');
  if (input.maximumCycleSpendLamports !== null && input.maximumDailySpendLamports !== null) {
    requireValue(BigInt(input.maximumCycleSpendLamports) <= BigInt(input.maximumDailySpendLamports), 'INVALID_LIMIT');
  }
  const missing = variableFields.filter(key => input[key] === null);
  if (requireReady && missing.length) throw new RewardError('POLICY_INCOMPLETE', 503);
  const policy = structuredClone(input);
  return freezeDeep({ policy, policyHash: await sha256(canonicalJson(policy)), missing, configurationComplete: missing.length === 0, activationEnabled: false });
}

// Cumulative entitlements preserve fractional carry across small receipts.
export function entitlements(workerLamports) {
  const total = atomic(workerLamports);
  const official = total * 15n / 90n;
  const child = total * 74n / 90n;
  const operations = total / 90n;
  return { official: official.toString(), child: child.toString(), operations: operations.toString(), dust: (total - official - child - operations).toString() };
}

export function allocationDelta(previousTotal, incoming) {
  const before = entitlements(previousTotal);
  const total = atomic(previousTotal) + atomic(incoming, { positive: true });
  const after = entitlements(total.toString());
  return { total: total.toString(), ...Object.fromEntries(['official', 'child', 'operations'].map(key => [key, (BigInt(after[key]) - BigInt(before[key])).toString()])), dust: after.dust };
}
