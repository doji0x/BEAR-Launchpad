import { PublicKey } from '@solana/web3.js';
import { NATIVE_MINT, TOKEN_PROGRAM_ID } from '@solana/spl-token';
import { atomic, MAX_U64, requireValue } from '../../../base44/shared/solRewards/primitives.js';
import { pump } from './pump-adapter.js';
import { boundedCashRpc } from './cash-rpc.js';
import { readLockedAccounts } from './lock-proof.js';

export function createCollectionPreview({ connection }) {
  connection = boundedCashRpc(connection);
  const online = new pump.OnlinePumpSdk(connection);
  return async source => {
    const locked = await readLockedAccounts(connection, { intent: source.intent, policy: source.manifest,
      programPins: source.program_pins, minimumSlot: Number(source.launch_slot), allowZeroSupply: true });
    const preview = await online.getMinimumDistributableFee(new PublicKey(source.source_mint), new PublicKey(source.manifest.workerAddress), {
      quoteMint: NATIVE_MINT, quoteTokenProgram: TOKEN_PROGRAM_ID, payer: new PublicKey(source.manifest.workerAddress),
    });
    requireValue(preview.feesQuoteMint.equals(NATIVE_MINT), 'CURVE_POLICY_MISMATCH');
    // SDK 4.1.0 includes the unswept curve bucket but explicitly excludes the
    // pool bucket. Add that bucket once for a scheduling estimate only. Rent,
    // simulation failure or a concurrent sweep can reduce the actual payout.
    // This number never enters a receipt, entitlement or cash credit.
    const poolFees = atomic(locked.pool?.creatorFees?.toString() ?? '0', { max: MAX_U64 });
    const vaultAndCurve = atomic(preview.distributableFees.toString(), { max: MAX_U64 });
    const gross = preview.canDistribute || poolFees > 0n ? vaultAndCurve + poolFees : 0n;
    requireValue(gross <= MAX_U64, 'UNSAFE_CASH_BALANCE');
    return { estimatedGrossLamports: gross.toString(), spendable: false };
  };
}
