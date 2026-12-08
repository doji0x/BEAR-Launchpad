import { createRequire } from 'node:module';
import { atomic, canonicalJson, MAX_U64, requireValue, sha256 } from '../../../base44/shared/solRewards/primitives.js';
import { pump } from './pump-adapter.js';
import { readLockedAccounts } from './lock-proof.js';
import { MAX_TRANSACTION_BYTES, readVerifiedLookupTables } from './launch.js';
const require = createRequire(import.meta.url);
const { PublicKey, TransactionMessage, VersionedTransaction, ComputeBudgetProgram } = require('@solana/web3.js');
const { NATIVE_MINT, TOKEN_PROGRAM_ID } = require('@solana/spl-token');

// Unsigned preparation only. Fee/rent reservation, custody and durable delivery
// must precede any future submission. No wallet balances are credited here.
export async function prepareFeeCollection({ connection, intent, policy, programPins, lookupAddresses = [], computeUnits = 600000, priorityMicroLamports = '0' }) {
  requireValue(Number.isSafeInteger(computeUnits) && computeUnits >= 1 && computeUnits <= 1400000, 'INVALID_COMPUTE_LIMIT');
  const price = atomic(priorityMicroLamports, { max: MAX_U64 });
  const priorityFee = (BigInt(computeUnits) * price + 999999n) / 1000000n;
  requireValue(priorityFee <= atomic(policy.maximumPriorityFeeLamports), 'PRIORITY_FEE_LIMIT');
  const latest = await connection.getLatestBlockhashAndContext('finalized');
  requireValue(Number.isSafeInteger(latest.context?.slot) && latest.context.slot >= 0 && Number.isSafeInteger(latest.value?.lastValidBlockHeight) && latest.value.lastValidBlockHeight > 0, 'INVALID_BLOCKHASH_CONTEXT');
  const locked = await readLockedAccounts(connection, { intent, policy, programPins, minimumSlot: latest.context.slot, allowZeroSupply: true });
  const mint = new PublicKey(intent.sourceMint), payer = new PublicKey(policy.workerAddress), sharingConfigAddress = pump.feeSharingConfigPda(mint);
  const common = { payer, mint, quoteMint: NATIVE_MINT, quoteTokenProgram: TOKEN_PROGRAM_ID };
  const instructions = [ComputeBudgetProgram.setComputeUnitLimit({ units: computeUnits }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: price }),
    await pump.PUMP_SDK.sweepCreatorFeeInstruction({ ...common, creator: sharingConfigAddress })];
  if (locked.pool) {
    instructions.push(await pump.PUMP_SDK.sweepPoolCreatorFeeInstruction({ ...common, coinCreator: locked.pool.coinCreator }));
    instructions.push(await pump.PUMP_SDK.transferCreatorFeesToPumpV2(common));
  }
  instructions.push(await pump.PUMP_SDK.distributeCreatorFees({ mint, sharingConfig: locked.config, sharingConfigAddress }));
  const tables = await readVerifiedLookupTables(connection, lookupAddresses, Number(locked.proof.observedSlot));
  const transaction = new VersionedTransaction(new TransactionMessage({ payerKey: payer, recentBlockhash: latest.value.blockhash, instructions }).compileToV0Message(tables));
  let size; try { size = transaction.serialize().length; } catch { size = Infinity; }
  requireValue(size <= MAX_TRANSACTION_BYTES, 'COLLECTION_LOOKUP_TABLE_REQUIRED');
  const simulation = await connection.simulateTransaction(transaction, { commitment: 'finalized', minContextSlot: Number(locked.proof.observedSlot), sigVerify: false, replaceRecentBlockhash: false });
  requireValue(Number.isSafeInteger(simulation.context?.slot) && simulation.context.slot >= Number(locked.proof.observedSlot) && simulation.value?.err === null && Number.isSafeInteger(simulation.value.unitsConsumed) && simulation.value.unitsConsumed > 0 && simulation.value.unitsConsumed <= computeUnits, 'COLLECTION_SIMULATION_FAILED');
  return { transaction, messageHash: await sha256(Buffer.from(transaction.message.serialize()).toString('base64')), transactionBytes: size,
    lastValidBlockHeight: latest.value.lastValidBlockHeight, simulationSlot: simulation.context.slot,
    simulationHash: await sha256(canonicalJson({ message: Buffer.from(transaction.message.serialize()).toString('base64'), slot: simulation.context.slot, units: simulation.value.unitsConsumed })),
    deploymentHash: locked.proof.deploymentHash, stateHash: locked.proof.stateHash, graduated: Boolean(locked.pool),
    sweepCount: locked.pool ? 2 : 1, priorityFeeLamports: priorityFee.toString(), activationEnabled: false };
}
