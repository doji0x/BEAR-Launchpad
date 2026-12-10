import { createRequire } from 'node:module';
import { address, requireValue } from '../../../base44/shared/solRewards/primitives.js';
import { validatePolicy } from '../../../base44/shared/solRewards/policy.js';
import { assertSdkCompatibility } from './compatibility.js';

// This isolated, pinned SDK graph does not upgrade historical Base44 adapters.
const require = createRequire(import.meta.url);
assertSdkCompatibility();
export const pump = require('@pump-fun/pump-sdk');
export const pumpSwap = require('@pump-fun/pump-swap-sdk');
const { PublicKey } = require('@solana/web3.js');
const { NATIVE_MINT, TOKEN_PROGRAM_ID } = require('@solana/spl-token');

// Offline building block only. P2 must combine create + these instructions in
// one reviewed transaction and prove final chain state before registration.
export async function buildSharingInstructions({ mint, creator, policy }) {
  await validatePolicy(policy, { requireReady: true });
  address(mint); address(creator);
  requireValue(mint.endsWith('BULL'), 'INVALID_MINT_SUFFIX');
  const mintKey = new PublicKey(mint), creatorKey = new PublicKey(creator);
  return [
    await pump.PUMP_SDK.createFeeSharingConfig({ mint: mintKey, creator: creatorKey, pool: null }),
    await pump.PUMP_SDK.updateFeeSharesV2({
      authority: creatorKey, mint: mintKey, currentShareholders: [creatorKey],
      newShareholders: [{ address: new PublicKey(policy.treasuryAddress), shareBps: 1000 }, { address: new PublicKey(policy.workerAddress), shareBps: 9000 }],
      quoteMint: NATIVE_MINT, quoteTokenProgram: TOKEN_PROGRAM_ID, bondingCurveComplete: false,
    }),
  ];
}
