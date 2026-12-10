import { createRequire } from 'node:module';
import { canonicalJson, hashValue, requireValue, sha256, signature as validSignature } from '../../../base44/shared/solRewards/primitives.js';
import { validateLaunchIntent } from '../../../base44/shared/solRewards/launchIntent.js';
import { pump } from './pump-adapter.js';
import { decodeCurveAccount, decodePoolAccount } from './protocol-layouts.js';
import { assertProgramSnapshot, assertSnapshot, bytesHash, programPinKeys } from './program-pins.js';
import { MAINNET_GENESIS, validateLaunchTransaction, verifyTransactionSignatures } from './launch.js';
const require = createRequire(import.meta.url), web3 = require('@solana/web3.js'), spl = require('@solana/spl-token');
const { PublicKey, TransactionMessage, VersionedTransaction } = web3;
const key = value => new PublicKey(value);

export function assertLockedAccounts({ mint, policy, config, curve, mintState, pool = null, allowZeroSupply = false }) {
  const configKey = pump.feeSharingConfigPda(key(mint));
  requireValue(config.mint.equals(key(mint)) && config.version === 2 && config.adminRevoked === true && config.status && Object.keys(config.status).length === 1 && Object.hasOwn(config.status, 'active'), 'SHARING_ADMIN_NOT_REVOKED');
  requireValue(config.shareholders.length === 2 && config.shareholders[0].address.equals(key(policy.treasuryAddress)) && config.shareholders[0].shareBps === 1000 && config.shareholders[1].address.equals(key(policy.workerAddress)) && config.shareholders[1].shareBps === 9000, 'REWARD_RECIPIENT_MISMATCH');
  requireValue(curve.creator.equals(configKey) && [PublicKey.default, spl.NATIVE_MINT].some(k => curve.quoteMint.equals(k)) && curve.depth === 0 && curve.isHolderReward === false && curve.isMayhemMode === false && curve.isCashbackCoin === false, 'CURVE_POLICY_MISMATCH');
  requireValue(mintState.isInitialized && mintState.decimals === 6 && mintState.mintAuthority === null && mintState.freezeAuthority === null && mintState.supply >= 0n && (allowZeroSupply === true || mintState.supply > 0n) && mintState.supply <= BigInt(curve.tokenTotalSupply.toString()), 'INVALID_MINT_AUTHORITY_OR_SUPPLY');
  if (pool) {
    requireValue(curve.complete && pool.baseMint.equals(key(mint)) && pool.quoteMint.equals(spl.NATIVE_MINT) && pool.coinCreator.equals(configKey) && pool.isHolderReward === false && pool.isMayhemMode === false && pool.isCashbackCoin === false, 'POOL_POLICY_MISMATCH');
  } else requireValue(!curve.complete, 'MIGRATION_IN_PROGRESS');
}

export async function readLockedAccounts(connection, { intent, policy, minimumSlot, programPins, allowZeroSupply = false }) {
  await validateLaunchIntent(intent, policy);
  requireValue(await connection.getGenesisHash() === MAINNET_GENESIS, 'WRONG_CLUSTER');
  const mint = key(intent.sourceMint), configKey = pump.feeSharingConfigPda(mint), curveKey = pump.bondingCurvePda(mint);
  const poolKey = pump.canonicalPumpPoolPdaWithQuote(mint, spl.NATIVE_MINT);
  const keys = [mint, configKey, curveKey, poolKey];
  // Program deployments and reward state come from one finalized bank snapshot.
  const response = await connection.getMultipleAccountsInfoAndContext([...keys, ...programPinKeys(programPins)], { commitment: 'finalized', minContextSlot: minimumSlot });
  assertSnapshot(response, minimumSlot, 10, 'STALE_LOCK_SNAPSHOT');
  const deploymentHash = await assertProgramSnapshot(programPins, response.value.slice(4));
  const accounts = response.value.slice(0, 4);
  const [mintInfo, configInfo, curveInfo, poolInfo] = accounts;
  requireValue(mintInfo?.owner.equals(spl.TOKEN_2022_PROGRAM_ID) && !mintInfo.executable && configInfo?.owner.equals(pump.PUMP_FEE_PROGRAM_ID) && !configInfo.executable && curveInfo?.owner.equals(pump.PUMP_PROGRAM_ID) && !curveInfo.executable && (!poolInfo || poolInfo.owner.equals(pump.PUMP_AMM_PROGRAM_ID) && !poolInfo.executable), 'LOCK_ACCOUNT_OWNER_MISMATCH');
  const config = pump.PUMP_SDK.decodeSharingConfig(configInfo), curve = decodeCurveAccount(curveInfo);
  const mintState = spl.unpackMint(mint, mintInfo, spl.TOKEN_2022_PROGRAM_ID);
  const pool = poolInfo ? decodePoolAccount(poolInfo) : null;
  assertLockedAccounts({ mint: intent.sourceMint, policy, config, curve, mintState, pool, allowZeroSupply });
  const accountEvidence = await Promise.all(accounts.map(async (info, i) => ({ address: keys[i].toBase58(), owner: info?.owner.toBase58() ?? null, dataHash: info ? await bytesHash(info.data) : null })));
  return { config, curve, pool, proof: { sharingConfig: configKey.toBase58(), observedSlot: response.context.slot.toString(), deploymentHash,
    stateHash: await sha256(canonicalJson(accountEvidence)), graduated: Boolean(pool), sdkVersion: '4.1.0' } };
}

export async function readLockedState(connection, options) {
  return (await readLockedAccounts(connection, options)).proof;
}

// Compare the finalized transaction with the durable, previously reviewed message.
// Current mutable ALT accounts are not used to reinterpret historical instructions.
export async function verifyFinalizedLaunch({ connection, intent, policy, stage, signature, messageHash, lookupTables, programPins }) {
  validSignature(signature); hashValue(messageHash);
  requireValue(await connection.getGenesisHash() === MAINNET_GENESIS, 'WRONG_CLUSTER');
  const tx = await connection.getTransaction(signature, { commitment: 'finalized', maxSupportedTransactionVersion: 0 });
  requireValue(tx?.meta && tx.meta.err === null && tx.version === 0 && Number.isSafeInteger(tx.slot) && tx.slot >= 0 && tx.transaction.signatures[0] === signature, 'LAUNCH_NOT_FINALIZED');
  const transaction = new VersionedTransaction(tx.transaction.message);
  const base58 = require('bs58').default ?? require('bs58');
  transaction.signatures = tx.transaction.signatures.map(s => base58.decode(s));
  await validateLaunchTransaction({ transaction, intent, policy, stage, lookupTables, expectedMessageHash: messageHash });
  await verifyTransactionSignatures(transaction);
  const historical = TransactionMessage.decompile(transaction.message, { accountKeysFromLookups: tx.meta.loadedAddresses ?? { writable: [], readonly: [] } });
  const saved = TransactionMessage.decompile(transaction.message, { addressLookupTableAccounts: lookupTables });
  const accountKeys = instructions => instructions.map(ix => [ix.programId.toBase58(), ...ix.keys.map(k => k.pubkey.toBase58())]);
  requireValue(canonicalJson(accountKeys(historical.instructions)) === canonicalJson(accountKeys(saved.instructions)), 'HISTORICAL_LOOKUP_MISMATCH');
  const state = await readLockedState(connection, { intent, policy, minimumSlot: tx.slot, programPins });
  const validated = await validateLaunchIntent(intent, policy);
  const proof = { sourceMint: intent.sourceMint, policyHash: validated.policyHash, intentHash: validated.intentHash, requestId: intent.requestId,
    signature, messageHash, finalizedSlot: tx.slot.toString(), ...state };
  return { ...proof, evidenceHash: await sha256(canonicalJson(proof)) };
}
