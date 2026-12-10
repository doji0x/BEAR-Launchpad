import { createRequire } from 'node:module';
import { canonicalJson, requireValue, RewardError, sha256 } from '../../../base44/shared/solRewards/primitives.js';
import { validateLaunchIntent, walletIntentMessage } from '../../../base44/shared/solRewards/launchIntent.js';
import { buildSharingInstructions, pump } from './pump-adapter.js';
import { decodeGlobalAccount } from './protocol-layouts.js';
import { assertProgramSnapshot, assertSnapshot, programPinKeys } from './program-pins.js';
const require = createRequire(import.meta.url);
const web3 = require('@solana/web3.js'), spl = require('@solana/spl-token'), BN = require('bn.js');
const { PublicKey, TransactionMessage, VersionedTransaction, ComputeBudgetProgram, AddressLookupTableProgram, AddressLookupTableAccount } = web3;
export const MAINNET_GENESIS = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
export const MAX_TRANSACTION_BYTES = 1232;
const key = value => new PublicKey(value);
const same = (a, b) => a.length === b.length && a.every((byte, i) => byte === b[i]);

export async function verifyWalletAuthorization(intent, policy, challenge, signatureBytes, actorRef, now = Date.now()) {
  requireValue(challenge.actorRef === actorRef && now >= challenge.issuedAt && now < challenge.expiresAt, 'CHALLENGE_EXPIRED_OR_WRONG_ACTOR');
  const message = new TextEncoder().encode(await walletIntentMessage(intent, policy, challenge));
  const publicKey = await crypto.subtle.importKey('raw', key(intent.walletAddress).toBytes(), 'Ed25519', false, ['verify']);
  requireValue(signatureBytes instanceof Uint8Array && signatureBytes.length === 64 && await crypto.subtle.verify('Ed25519', publicKey, signatureBytes, message), 'INVALID_WALLET_AUTHORIZATION');
  return { intentHash: (await validateLaunchIntent(intent, policy)).intentHash, authorizationHash: await sha256(Buffer.from(signatureBytes).toString('base64')) };
}

export async function launchInstructions(intent, policy, stage = 'create_lock') {
  await validateLaunchIntent(intent, policy);
  requireValue(['create_lock', 'create_lock_buy'].includes(stage), 'INVALID_LAUNCH_STAGE');
  requireValue(stage !== 'create_lock_buy' || intent.firstBuy !== null, 'FIRST_BUY_REQUIRED');
  const mint = key(intent.sourceMint), user = key(intent.walletAddress);
  const instructions = [
    ComputeBudgetProgram.setComputeUnitLimit({ units: intent.computeUnits }),
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports: BigInt(intent.priorityMicroLamports) }),
    await pump.PUMP_SDK.createV2Instruction({ mint, user, creator: user, name: intent.name, symbol: intent.symbol, uri: intent.metadataUri, mayhemMode: false, cashback: false, holderReward: false, quoteMint: spl.NATIVE_MINT, quoteTokenProgram: spl.TOKEN_PROGRAM_ID }),
    ...await buildSharingInstructions({ mint: intent.sourceMint, creator: intent.walletAddress, policy }),
  ];
  if (stage === 'create_lock_buy') {
    const buy = intent.firstBuy;
    instructions.push(spl.createAssociatedTokenAccountIdempotentInstruction(user, spl.getAssociatedTokenAddressSync(mint, user, false, spl.TOKEN_2022_PROGRAM_ID), user, mint, spl.TOKEN_2022_PROGRAM_ID));
    instructions.push(await pump.PUMP_SDK.getBuyV2InstructionRaw({ mint, user, creator: pump.feeSharingConfigPda(mint), tokenProgram: spl.TOKEN_2022_PROGRAM_ID,
      quoteMint: spl.NATIVE_MINT, quoteTokenProgram: spl.TOKEN_PROGRAM_ID, amount: new BN(buy.minimumTokens), quoteAmount: new BN(buy.quoteLamports),
      feeRecipient: key(buy.feeRecipient), buybackFeeRecipient: key(buy.buybackFeeRecipient) }));
  }
  return instructions;
}

function compile(intent, instructions, blockhash, lookupTables) {
  return new VersionedTransaction(new TransactionMessage({ payerKey: key(intent.walletAddress), instructions, recentBlockhash: blockhash }).compileToV0Message(lookupTables));
}
function size(transaction) {
  // The web3 serializer can itself reject very large messages. Never drop an instruction.
  try { return transaction.serialize().length; } catch { return Infinity; }
}

export async function buildAtomicLaunch({ intent, policy, blockhash, lookupTables = [] }) {
  const approval = await validateLaunchIntent(intent, policy); key(blockhash);
  let stage = intent.firstBuy ? 'create_lock_buy' : 'create_lock';
  let instructions = await launchInstructions(intent, policy, stage);
  let transaction = compile(intent, instructions, blockhash, lookupTables);
  if (size(transaction) > MAX_TRANSACTION_BYTES && stage === 'create_lock_buy') {
    stage = 'create_lock';
    instructions = await launchInstructions(intent, policy, stage);
    transaction = compile(intent, instructions, blockhash, lookupTables);
  }
  if (size(transaction) > MAX_TRANSACTION_BYTES) throw new RewardError('LOOKUP_TABLE_REQUIRED', 409);
  return { ...approval, stage, firstBuyDeferred: stage === 'create_lock' && intent.firstBuy !== null, transaction,
    transactionBytes: size(transaction), messageHash: await sha256(Buffer.from(transaction.message.serialize()).toString('base64')) };
}

export async function validateLaunchTransaction({ transaction, intent, policy, stage, lookupTables = [], expectedMessageHash }) {
  await validateLaunchIntent(intent, policy);
  requireValue(transaction.version === 0 && size(transaction) <= MAX_TRANSACTION_BYTES, 'INVALID_TRANSACTION_SIZE_OR_VERSION');
  const header = transaction.message.header;
  requireValue(header.numRequiredSignatures === 2 && header.numReadonlySignedAccounts === 0 && transaction.signatures.length === 2 &&
    transaction.message.staticAccountKeys[0].equals(key(intent.walletAddress)) && transaction.message.staticAccountKeys[1].equals(key(intent.sourceMint)), 'INVALID_LAUNCH_SIGNERS');
  const expected = compile(intent, await launchInstructions(intent, policy, stage), transaction.message.recentBlockhash, lookupTables);
  requireValue(size(expected) <= MAX_TRANSACTION_BYTES, 'UNAPPROVED_LAUNCH_MESSAGE');
  requireValue(same(expected.message.serialize(), transaction.message.serialize()), 'UNAPPROVED_LAUNCH_MESSAGE');
  const messageHash = await sha256(Buffer.from(transaction.message.serialize()).toString('base64'));
  if (expectedMessageHash !== undefined) requireValue(messageHash === expectedMessageHash, 'MESSAGE_HASH_MISMATCH');
  return messageHash;
}

export async function verifyTransactionSignatures(transaction, { requireAll = true } = {}) {
  const message = transaction.message.serialize();
  requireValue(transaction.signatures.length === transaction.message.header.numRequiredSignatures, 'INVALID_SIGNATURE_COUNT');
  for (let i = 0; i < transaction.signatures.length; i++) {
    const signature = transaction.signatures[i];
    if (!requireAll && signature.every(byte => byte === 0)) continue;
    const publicKey = await crypto.subtle.importKey('raw', transaction.message.staticAccountKeys[i].toBytes(), 'Ed25519', false, ['verify']);
    requireValue(await crypto.subtle.verify('Ed25519', publicKey, signature, message), 'INVALID_TRANSACTION_SIGNATURE');
  }
}

export async function readVerifiedLookupTables(connection, addresses, minimumSlot = 0) {
  requireValue(Array.isArray(addresses) && addresses.length <= 4 && new Set(addresses).size === addresses.length, 'INVALID_LOOKUP_TABLES');
  if (!addresses.length) return [];
  const response = await connection.getMultipleAccountsInfoAndContext(addresses.map(key), { commitment: 'finalized', minContextSlot: minimumSlot });
  assertSnapshot(response, minimumSlot, addresses.length, 'STALE_LOOKUP_SNAPSHOT');
  return response.value.map((info, i) => {
    requireValue(info?.owner.equals(AddressLookupTableProgram.programId) && !info.executable, 'INVALID_LOOKUP_OWNER');
    const state = AddressLookupTableAccount.deserialize(info.data);
    // Frozen tables eliminate a mutable authority from approved launch messages.
    requireValue(state.authority === undefined && state.deactivationSlot === 2n ** 64n - 1n && response.context.slot > state.lastExtendedSlot, 'UNUSABLE_LOOKUP_TABLE');
    return new AddressLookupTableAccount({ key: key(addresses[i]), state });
  });
}

export async function prepareAtomicLaunch({ connection, intent, policy, lookupAddresses = [], programPins }) {
  requireValue(await connection.getGenesisHash() === MAINNET_GENESIS, 'WRONG_CLUSTER');
  await validateLaunchIntent(intent, policy);
  const latest = await connection.getLatestBlockhashAndContext('finalized');
  requireValue(Number.isSafeInteger(latest.context?.slot) && latest.context.slot >= 0 && Number.isSafeInteger(latest.value?.lastValidBlockHeight) && latest.value.lastValidBlockHeight > 0, 'INVALID_BLOCKHASH_CONTEXT');
  const programKeys = programPinKeys(programPins);
  const mint = key(intent.sourceMint);
  const vacancyKeys = [mint,pump.feeSharingConfigPda(mint),pump.bondingCurvePda(mint),pump.canonicalPumpPoolPdaWithQuote(mint,spl.NATIVE_MINT)];
  const snapshot = await connection.getMultipleAccountsInfoAndContext([...programKeys, pump.GLOBAL_PDA,...vacancyKeys], { commitment: 'finalized', minContextSlot: latest.context.slot });
  assertSnapshot(snapshot, latest.context.slot, 11, 'STALE_PROGRAM_SNAPSHOT');
  requireValue(snapshot.value.slice(7).every(info => info === null), 'MINT_ALREADY_OCCUPIED');
  const deploymentHash = await assertProgramSnapshot(programPins, snapshot.value.slice(0, 6));
  if (intent.firstBuy) {
    const info = snapshot.value[6];
    requireValue(info?.owner.equals(pump.PUMP_PROGRAM_ID) && !info.executable, 'INVALID_GLOBAL_OWNER');
    const global = decodeGlobalAccount(info);
    const fee = key(intent.firstBuy.feeRecipient), buyback = key(intent.firstBuy.buybackFeeRecipient);
    requireValue(!fee.equals(PublicKey.default) && !buyback.equals(PublicKey.default) && [global.feeRecipient, ...global.feeRecipients].some(k => k.equals(fee)) && global.buybackFeeRecipients.some(k => k.equals(buyback)), 'INVALID_PROTOCOL_FEE_RECIPIENT');
  }
  const lookupTables = await readVerifiedLookupTables(connection, lookupAddresses, snapshot.context.slot);
  const prepared = await buildAtomicLaunch({ intent, policy, blockhash: latest.value.blockhash, lookupTables });
  await validateLaunchTransaction({ ...prepared, policy, lookupTables });
  const result = await connection.simulateTransaction(prepared.transaction, { commitment: 'finalized', minContextSlot: snapshot.context.slot, sigVerify: false, replaceRecentBlockhash: false });
  requireValue(result.context?.slot >= snapshot.context.slot && result.value?.err === null && Number.isSafeInteger(result.value.unitsConsumed) && result.value.unitsConsumed > 0 && result.value.unitsConsumed <= intent.computeUnits, 'LAUNCH_SIMULATION_FAILED');
  // Signed bytes, wallet approvals, submission and durable recovery belong to the
  // gateway/custody boundary. This function only prepares a validated unsigned plan.
  return { ...prepared, deploymentHash, lookupTables, lastValidBlockHeight: latest.value.lastValidBlockHeight, lookupAddresses: [...lookupAddresses], simulationSlot: result.context.slot,
    simulationHash: await sha256(canonicalJson({ slot: result.context.slot, err: null, unitsConsumed: result.value.unitsConsumed })), activationEnabled: false };
}

export function lookupAddressesFor(instructions) {
  const excluded = new Set(instructions.map(ix => ix.programId.toBase58()));
  for (const ix of instructions) for (const account of ix.keys) if (account.isSigner) excluded.add(account.pubkey.toBase58());
  return [...new Set(instructions.flatMap(ix => ix.keys.map(k => k.pubkey.toBase58())))].filter(k => !excluded.has(k));
}
