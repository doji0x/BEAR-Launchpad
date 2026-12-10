import { SOL_MINT, TREASURY } from './policy.js';

// No environment-variable override: activation requires the new verified gateway.
export function launchAvailability() {
  return {
    launchEnabled: false, activationEnabled: false, fixedRewardPolicy: true,
    reason: 'New launches are paused while the mandatory SOL rewards policy is being connected.',
    pairs: [{ mint: SOL_MINT, symbol: 'SOL', decimals: 9 }],
    treasuryAddress: TREASURY, workerAddress: null, officialMint: null,
    creatorRewardSharesBps: { treasury: 1000, worker: 9000 },
    grossRewardAllocationBps: { treasury: 1000, officialBuyAndBurn: 1500, originatingCoinBuyAndBurn: 7400, operations: 100 },
    mintSuffix: 'BULL', holderRewardEnabled: false, creatorFeeConfigurable: false,
  };
}

export function retiredLaunchResponse() {
  return Response.json({ error: launchAvailability().reason, code: 'LEGACY_LAUNCH_RETIRED', enabled: false }, { status: 410 });
}

export function gateLegacyLaunch(surface, action) {
  if (action === 'options') return Response.json(launchAvailability());
  const reads = surface === 'publicPumpLaunch' ? ['check', 'checkNormal', 'confirm', 'resume', 'confirmSharing'] : ['confirm', 'history'];
  return reads.includes(action) ? null : retiredLaunchResponse();
}
