import bs58 from 'bs58';
import { PublicKey, SystemProgram, VersionedTransaction, ComputeBudgetProgram } from '@solana/web3.js';
import { address, atomic, canonicalJson, MAX_U64, requireValue, sha256, signature as checkSignature } from '../../../base44/shared/solRewards/primitives.js';
import { MAINNET_GENESIS, verifyTransactionSignatures } from './launch.js';
import { transactionInvocations } from './reward-proof.js';

export const exactBalance = value => {
  requireValue(Number.isSafeInteger(value) && value >= 0, 'UNSAFE_CASH_BALANCE');
  return BigInt(value);
};

export async function readCashAccount(connection, workerAddress, minimumSlot) {
  address(workerAddress);
  requireValue(Number.isSafeInteger(minimumSlot) && minimumSlot >= 0, 'INVALID_CASH_SLOT');
  requireValue(await connection.getGenesisHash() === MAINNET_GENESIS, 'WRONG_CLUSTER');
  const result = await connection.getAccountInfoAndContext(new PublicKey(workerAddress), { commitment: 'finalized', minContextSlot: minimumSlot });
  requireValue(Number.isSafeInteger(result?.context?.slot) && result.context.slot >= minimumSlot, 'STALE_CASH_SNAPSHOT');
  const info = result.value;
  requireValue(info === null || info.owner.equals(SystemProgram.programId) && info.executable === false && info.data.length === 0, 'INVALID_CASH_ACCOUNT');
  return { slot: result.context.slot.toString(), balanceLamports: (info ? exactBalance(info.lamports) : 0n).toString() };
}

// Bootstrap supports a new, empty worker. Existing funded wallets need a
// separately reviewed historical bootstrap; a caller cannot invent an opening.
export async function proveCashOpening(connection, workerAddress) {
  requireValue(PublicKey.isOnCurve(new PublicKey(workerAddress).toBytes()), 'INVALID_CASH_ACCOUNT');
  const snapshot = await readCashAccount(connection,workerAddress,0);
  const history = await connection.getSignaturesForAddress(new PublicKey(workerAddress), { limit: 1, minContextSlot: Number(snapshot.slot) }, 'finalized');
  requireValue(snapshot.balanceLamports === '0' && Array.isArray(history) && history.length === 0, 'CASH_BOOTSTRAP_REQUIRED');
  const evidence = { schemaVersion: 1, method: 'empty-worker/v1', cluster: 'mainnet-beta', workerAddress, ...snapshot };
  return { evidence, evidenceHash: await sha256(canonicalJson(evidence)) };
}

export async function verifyCashTransaction(connection, { workerAddress, signature, slot }) {
  address(workerAddress); checkSignature(signature); atomic(slot,{ positive: true,max: MAX_U64 });
  requireValue(PublicKey.isOnCurve(new PublicKey(workerAddress).toBytes()), 'INVALID_CASH_ACCOUNT');
  requireValue(await connection.getGenesisHash() === MAINNET_GENESIS, 'WRONG_CLUSTER');
  const tx = await connection.getTransaction(signature, { commitment: 'finalized',maxSupportedTransactionVersion: 0 });
  requireValue(tx?.meta && Object.hasOwn(tx.meta,'err') && (tx.meta.err === null || typeof tx.meta.err === 'object' || typeof tx.meta.err === 'string' && tx.meta.err.length <= 256) &&
    [0,'legacy'].includes(tx.version) && Number.isSafeInteger(tx.slot) && tx.slot.toString() === slot && tx.transaction.signatures[0] === signature, 'FINALIZED_HISTORY_UNAVAILABLE');
  const signed = new VersionedTransaction(tx.transaction.message);
  signed.signatures = tx.transaction.signatures.map(s => bs58.decode(s)); await verifyTransactionSignatures(signed);
  const message = signed.message, keys = message.getAccountKeys({ accountKeysFromLookups: tx.meta.loadedAddresses ?? { writable: [],readonly: [] } });
  const all = keys.keySegments().flat().map(k => k.toBase58()), index = all.indexOf(workerAddress);
  requireValue(index >= 0 && all.filter(a => a === workerAddress).length === 1 && tx.meta.preBalances?.length === all.length && tx.meta.postBalances?.length === all.length, 'CASH_BALANCE_HISTORY_REQUIRED');
  // The credit-only verifier cannot authorize a worker signature. The observer
  // routes that case to exact persisted-attempt settlement, including failed
  // transactions and offsetting credits. Unknown signatures still stop history.
  requireValue(!message.staticAccountKeys.slice(0,message.header.numRequiredSignatures).some(k => k.toBase58() === workerAddress), 'UNRECONCILED_WORKER_SIGNATURE');
  const before = exactBalance(tx.meta.preBalances[index]), after = exactBalance(tx.meta.postBalances[index]);
  requireValue(after >= before && (tx.meta.err === null || after === before), 'UNRECONCILED_CASH_DEBIT');
  if (tx.meta.err === null) for (const node of transactionInvocations(tx)) {
    if (node.programId !== SystemProgram.programId.toBase58() || !node.accounts.includes(workerAddress)) continue;
    // Preserve System ownership. Reject assignment, seeded creation, allocation,
    // nonce operations and debits, even inside a caught CPI. Only an incoming
    // ordinary System transfer is reviewed in this reservation-only release.
    requireValue(node.data.length === 12 && node.data.readUInt32LE(0) === 2 && node.accounts.length === 2 &&
      node.accounts[1] === workerAddress && node.accounts[0] !== workerAddress,'UNRECONCILED_WORKER_INSTRUCTION');
  }
  const evidence = { schemaVersion: 1, method: 'worker-cash-credit/v1', cluster: 'mainnet-beta', workerAddress, signature, slot,
    messageHash: await sha256(Buffer.from(message.serialize()).toString('base64')), preLamports: before.toString(),postLamports: after.toString(),
    creditLamports: (after-before).toString(), failed: tx.meta.err !== null };
  return { evidence,evidenceHash: await sha256(canonicalJson(evidence)),tx };
}

// An explicit operator seed is a real, isolated System transfer. It is never a
// creator payout, refundable rent or an inferred difference in wallet balances.
export async function verifyOperatingSeed(connection, input) {
  const proof = await verifyCashTransaction(connection,input), { tx,evidence } = proof;
  requireValue(!evidence.failed && BigInt(evidence.creditLamports) > 0n, 'INVALID_OPERATING_SEED');
  const message = tx.transaction.message, keys = message.getAccountKeys({ accountKeysFromLookups: tx.meta.loadedAddresses ?? { writable: [],readonly: [] } });
  const instructions = message.compiledInstructions;
  requireValue(message.header.numRequiredSignatures === 1 && instructions.length >= 1 && instructions.length <= 3 &&
    Array.isArray(tx.meta.innerInstructions) && tx.meta.innerInstructions.length === 0, 'INVALID_OPERATING_SEED');
  for (const ix of instructions.slice(0,-1)) requireValue(keys.get(ix.programIdIndex).equals(ComputeBudgetProgram.programId) &&
    (ix.data[0] === 2 && ix.data.length === 5 || ix.data[0] === 3 && ix.data.length === 9) && ix.accountKeyIndexes.length === 0, 'INVALID_OPERATING_SEED');
  const last = instructions.at(-1), accounts = last.accountKeyIndexes.map(i => keys.get(i).toBase58()), data = Buffer.from(last.data);
  requireValue(keys.get(last.programIdIndex).equals(SystemProgram.programId) && accounts.length === 2 &&
    accounts[0] === message.staticAccountKeys[0].toBase58() && accounts[1] === input.workerAddress && data.length === 12 && data.readUInt32LE(0) === 2 &&
    data.readBigUInt64LE(4).toString() === evidence.creditLamports, 'INVALID_OPERATING_SEED');
  return { evidence: { ...evidence, method: 'operator-seed/v1',sender: accounts[0] },cashEvidenceHash: proof.evidenceHash };
}
