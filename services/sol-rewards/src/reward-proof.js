import { createRequire } from 'node:module';
import { atomic, MAX_U64, requireValue, sha256, signature as validSignature } from '../../../base44/shared/solRewards/primitives.js';
import { validateLaunchIntent } from '../../../base44/shared/solRewards/launchIntent.js';
import { pump } from './pump-adapter.js';
import { MAINNET_GENESIS, verifyTransactionSignatures } from './launch.js';
import { readLockedAccounts } from './lock-proof.js';
import { programPinKeys } from './program-pins.js';
import { assessCollectionFunding } from './funding-proof.js';
const require = createRequire(import.meta.url);
const { PublicKey, VersionedTransaction, SystemProgram } = require('@solana/web3.js');
const { NATIVE_MINT, TOKEN_PROGRAM_ID } = require('@solana/spl-token');
const bs58 = require('bs58').default;
import { createPayoutProof } from '../../../base44/shared/solRewards/chain/payout-proof.js';
export const { transactionInvocations, authenticateInvocationTrace, proveDistribution } = createPayoutProof({ PublicKey, SystemProgram, NATIVE_MINT, TOKEN_PROGRAM_ID, bs58, pump });
const program = pump.getPumpProgram(null);
const discriminator = name => Buffer.from(program.idl.instructions.find(ix => ix.name === name).discriminator);
const v1 = discriminator('distributeCreatorFees'), v2 = discriminator('distributeCreatorFeesV2');
const prefix = (data, bytes) => data.subarray(0, bytes.length).equals(bytes);
// RPC metadata remains a trusted source, not a cryptographic execution proof.
// Production acceptance requires archived history and deployed-program fixtures.
export async function verifyRewardTransaction({ connection, intent, policy, programPins, launchSignature, launchSlot, signature, expectedSlot }) {
  await validateLaunchIntent(intent, policy); validSignature(signature); validSignature(launchSignature);
  atomic(launchSlot, { positive: true, max: MAX_U64 }); atomic(expectedSlot, { positive: true, max: MAX_U64 });
  programPinKeys(programPins);
  requireValue(signature !== launchSignature && BigInt(expectedSlot) >= BigInt(launchSlot), 'PRELAUNCH_RECEIPT');
  requireValue(programPins.every(pin => BigInt(expectedSlot) > BigInt(pin.deploymentSlot)), 'HISTORICAL_DEPLOYMENT_UNPROVEN');
  requireValue(await connection.getGenesisHash() === MAINNET_GENESIS, 'WRONG_CLUSTER');
  const tx = await connection.getTransaction(signature, { commitment: 'finalized', maxSupportedTransactionVersion: 0 });
  requireValue(tx?.meta && Object.hasOwn(tx.meta,'err') && (tx.meta.err === null || typeof tx.meta.err === 'object' || typeof tx.meta.err === 'string' && tx.meta.err.length <= 256) && [0, 'legacy'].includes(tx.version) && Number.isSafeInteger(tx.slot) && tx.slot.toString() === expectedSlot && tx.transaction.signatures[0] === signature, 'FINALIZED_HISTORY_UNAVAILABLE');
  const transaction = new VersionedTransaction(tx.transaction.message);
  transaction.signatures = tx.transaction.signatures.map(s => bs58.decode(s));
  await verifyTransactionSignatures(transaction);
  const messageHash = await sha256(Buffer.from(transaction.message.serialize()).toString('base64'));
  if (tx.meta.err !== null) return { outcome: 'failed', messageHash, distributions: [] };
  const nodes = transactionInvocations(tx);
  // Even an unrecognized successful instruction must not advance past a new,
  // unreviewed deployment. Otherwise an upgrade could silently hide payouts.
  const locked = await readLockedAccounts(connection, { intent, policy, programPins, minimumSlot: tx.slot, allowZeroSupply: true });
  const candidates = nodes.filter(n => n.programId === pump.PUMP_PROGRAM_ID.toBase58() && (prefix(n.data, v1) || prefix(n.data, v2)) && n.accounts[prefix(n.data, v2) ? 1 : 0] === intent.sourceMint);
  if (!candidates.length) return { outcome: 'irrelevant', messageHash, distributions: [] };
  authenticateInvocationTrace(nodes, tx.meta.logMessages);
  const distributions = [];
  for (const candidate of candidates) {
    if (!candidate.committed) continue;
    distributions.push(await proveDistribution(candidate, { intent, policy, signature, slot: expectedSlot, messageHash, deploymentHash: locked.proof.deploymentHash, config: locked.config }));
  }
  const fundingAssessments = await assessCollectionFunding({ tx,nodes,intent,policy,config: locked.config,distributions });
  return { outcome: distributions.length ? 'distributed' : 'irrelevant', messageHash, distributions, fundingAssessments };
}
