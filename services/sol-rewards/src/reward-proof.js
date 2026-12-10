import { createRequire } from 'node:module';
import { atomic, canonicalJson, MAX_U64, requireValue, sha256, signature as validSignature } from '../../../base44/shared/solRewards/primitives.js';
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
const key = value => new PublicKey(value);
const program = pump.getPumpProgram(null);
const discriminator = name => Buffer.from(program.idl.instructions.find(ix => ix.name === name).discriminator);
const v1 = discriminator('distributeCreatorFees'), v2 = discriminator('distributeCreatorFeesV2');
// Anchor emit_cpi! instruction discriminator, followed by the IDL event discriminator.
const eventPrefix = Buffer.concat([Buffer.from('e445a52e51cb9a1d', 'hex'), Buffer.from(program.idl.events.find(e => e.name === 'distributeCreatorFeesEvent').discriminator)]);
const prefix = (data, bytes) => data.subarray(0, bytes.length).equals(bytes);
const silentPrecompiles = new Set(['Ed25519SigVerify111111111111111111111111111', 'KeccakSecp256k11111111111111111111111111111', 'Secp256r1SigVerify1111111111111111111111111']);

// Build a call tree from the historical compiled instructions, never current ALTs.
// Inner ordinal is the RPC's flat ordinal within its outer instruction: stable on replay.
export function transactionInvocations(tx) {
  const message = tx.transaction.message;
  const keys = message.getAccountKeys({ accountKeysFromLookups: tx.meta.loadedAddresses ?? { writable: [], readonly: [] } });
  const addressAt = index => {
    requireValue(Number.isSafeInteger(index) && index >= 0 && index < keys.length, 'INVALID_INSTRUCTION_ACCOUNT');
    return keys.get(index).toBase58();
  };
  const groups = new Map();
  requireValue(Array.isArray(tx.meta.innerInstructions), 'INNER_HISTORY_REQUIRED');
  for (const group of tx.meta.innerInstructions) {
    requireValue(Number.isSafeInteger(group.index) && group.index >= 0 && group.index < message.compiledInstructions.length && !groups.has(group.index) && Array.isArray(group.instructions), 'INVALID_INNER_HISTORY');
    groups.set(group.index, group.instructions);
  }
  const nodes = [];
  const node = (ix, path, depth, parent, inner = false) => {
    const indices = inner ? ix.accounts : ix.accountKeyIndexes;
    requireValue(Array.isArray(indices) && indices.length <= 256, 'INVALID_INSTRUCTION_ACCOUNT');
    const data = inner ? Buffer.from(bs58.decode(ix.data)) : Buffer.from(ix.data);
    requireValue(data.length <= 65536, 'INVALID_INSTRUCTION_DATA');
    const value = { path, depth, parent, children: [], programId: addressAt(ix.programIdIndex), accounts: indices.map(addressAt), data, succeeded: false };
    if (parent) parent.children.push(value);
    nodes.push(value); return value;
  };
  message.compiledInstructions.forEach((ix, outer) => {
    const root = node(ix, `${outer}`, 1, null), stack = [root];
    (groups.get(outer) ?? []).forEach((inner, ordinal) => {
      const depth = inner.stackHeight;
      requireValue(Number.isSafeInteger(depth) && depth >= 2 && depth <= 8 && depth <= stack.length + 1, 'INVOCATION_DEPTH_REQUIRED');
      stack.length = depth - 1;
      stack.push(node(inner, `${outer}/${ordinal}`, depth, stack.at(-1), true));
    });
  });
  requireValue(nodes.length <= 4096, 'INVOCATION_LIMIT');
  return nodes;
}

// A successful outer transaction can contain a failed CPI caught by its caller.
// Require complete runtime frames and all successful ancestors. Program log/data
// text cannot fabricate these anchored runtime lines, including embedded newlines.
export function authenticateInvocationTrace(nodes, logs) {
  requireValue(Array.isArray(logs) && logs.length <= 20000 && logs.every(line => typeof line === 'string' && line.length <= 65536) && logs.reduce((total,line) => total+line.length,0) <= 2000000, 'RUNTIME_TRACE_REQUIRED');
  const stack = []; let position = 0;
  const skipPrecompiles = () => {
    while (!stack.length && nodes[position]?.depth === 1 && !nodes[position].children.length && silentPrecompiles.has(nodes[position].programId)) nodes[position++].succeeded = true;
  };
  for (const line of logs) {
    const invoke = /^Program ([1-9A-HJ-NP-Za-km-z]{32,44}) invoke \[([1-8])\]$/.exec(line);
    if (invoke) {
      skipPrecompiles();
      const next = nodes[position++];
      requireValue(next && next.programId === invoke[1] && next.depth === Number(invoke[2]) && next.depth === stack.length + 1 && next.parent === (stack.at(-1) ?? null), 'RUNTIME_TRACE_MISMATCH');
      stack.push(next); continue;
    }
    const finish = /^Program ([1-9A-HJ-NP-Za-km-z]{32,44}) (success|failed: [^\r\n]*)$/.exec(line);
    if (finish) {
      const current = stack.pop();
      requireValue(current?.programId === finish[1], 'RUNTIME_TRACE_MISMATCH');
      current.succeeded = finish[2] === 'success';
    }
  }
  skipPrecompiles();
  requireValue(position === nodes.length && !stack.length && nodes.filter(n => n.depth === 1).every(n => n.succeeded), 'INCOMPLETE_RUNTIME_TRACE');
  const committed = value => value.succeeded && (!value.parent || committed(value.parent));
  for (const node of nodes) node.committed = committed(node);
}

async function proveDistribution(node, { intent, policy, signature, slot, messageHash, deploymentHash, config }) {
  const isV2 = prefix(node.data, v2), mint = key(intent.sourceMint), sharingConfigAddress = pump.feeSharingConfigPda(mint);
  requireValue(!isV2 || node.data.length === 9 && [0, 1].includes(node.data[8]), 'DISTRIBUTION_INSTRUCTION_MISMATCH');
  const expected = isV2 ? await pump.PUMP_SDK.distributeCreatorFeesV2({ mint, sharingConfig: config, sharingConfigAddress,
    quoteMint: NATIVE_MINT, quoteTokenProgram: TOKEN_PROGRAM_ID, payer: key(node.accounts[0]), shouldInitializeAta: Boolean(node.data[8]) }) :
    await pump.PUMP_SDK.distributeCreatorFees({ mint, sharingConfig: config, sharingConfigAddress });
  requireValue(expected.data.equals(node.data) && canonicalJson(node.accounts) === canonicalJson(expected.keys.map(k => k.pubkey.toBase58())), 'DISTRIBUTION_INSTRUCTION_MISMATCH');
  const events = node.children.filter(child => child.programId === pump.PUMP_PROGRAM_ID.toBase58() && prefix(child.data, eventPrefix));
  requireValue(events.length === 1, 'DISTRIBUTION_EVENT_REQUIRED');
  const eventNode = events[0];
  requireValue(eventNode.committed && eventNode.children.length === 0 && canonicalJson(eventNode.accounts) === canonicalJson([pump.PUMP_EVENT_AUTHORITY_PDA.toBase58()]), 'UNAUTHENTICATED_DISTRIBUTION_EVENT');
  const body = eventNode.data.subarray(eventPrefix.length);
  requireValue(body.length === 248, 'NONCANONICAL_DISTRIBUTION_EVENT');
  requireValue(body.readUInt32LE(136) === 2, 'DISTRIBUTION_SHARE_MISMATCH');
  const event = pump.PUMP_SDK.decodeDistributeCreatorFeesEvent(body);
  requireValue(program.coder.types.encode('distributeCreatorFeesEvent', event).equals(body), 'NONCANONICAL_DISTRIBUTION_EVENT');
  requireValue(event.mint.equals(mint) && event.bondingCurve.equals(pump.bondingCurvePda(mint)) && event.sharingConfig.equals(sharingConfigAddress) && event.admin.equals(config.admin) &&
    [NATIVE_MINT, PublicKey.default].some(q => q.equals(event.quoteMint)), 'DISTRIBUTION_EVENT_MISMATCH');
  requireValue(event.shareholders.length === 2 && event.shareholders.every((s, i) => s.address.equals(config.shareholders[i].address) && s.shareBps === config.shareholders[i].shareBps), 'DISTRIBUTION_SHARE_MISMATCH');
  const vault = pump.creatorVaultPda(sharingConfigAddress).toBase58(), recipients = [policy.treasuryAddress, policy.workerAddress];
  const amounts = new Map(recipients.map(recipient => [recipient, 0n])), transfers = [];
  for (const child of node.children) {
    if (child === eventNode) continue;
    requireValue(child.committed && !child.children.length && child.programId === SystemProgram.programId.toBase58() && child.data.length === 12 && child.data.readUInt32LE(0) === 2 &&
      child.accounts.length === 2 && child.accounts[0] === vault && amounts.has(child.accounts[1]), 'UNEXPECTED_DISTRIBUTION_TRANSFER');
    const amount = child.data.readBigUInt64LE(4), recipient = child.accounts[1];
    requireValue(!transfers.some(t => t.recipient === recipient), 'DUPLICATE_RECIPIENT_TRANSFER');
    amounts.set(recipient, amount);
    transfers.push({ instructionPath: child.path, recipient, amountLamports: amount.toString() });
  }
  const treasury = amounts.get(policy.treasuryAddress), worker = amounts.get(policy.workerAddress), paid = treasury + worker;
  const reported = atomic(event.distributed.toString(), { max: MAX_U64 });
  // Record actual transfers, never infer a payout from percentages or a net wallet
  // balance. Allow at most the two-recipient integer remainder; do not credit it.
  requireValue(paid <= reported && reported - paid <= 1n && paid <= MAX_U64, 'DISTRIBUTION_TOTAL_MISMATCH');
  const near = (actual, bps) => { const difference = actual * 10000n - reported * bps; return difference >= -10000n && difference <= 10000n; };
  requireValue(near(treasury, 1000n) && near(worker, 9000n), 'DISTRIBUTION_AMOUNT_MISMATCH');
  // A distribution proves the outgoing payout, not the origin of every vault
  // lamport. Direct vault donations require a separate inflow-history proof.
  // These observed credits cannot authorize any purchase/reservation by themselves.
  const evidence = { schemaVersion: 1, fundingProvenance: 'unverified', spendable: false, cluster: 'mainnet-beta', sourceMint: intent.sourceMint, policyHash: intent.policyHash,
    signature, instructionPath: node.path, slot, messageHash, deploymentHash, sharingConfig: sharingConfigAddress.toBase58(), creatorVault: vault,
    eventInstructionPath: eventNode.path, eventDataBase64: eventNode.data.toString('base64'), transfers,
    treasuryRecipient: policy.treasuryAddress, workerRecipient: policy.workerAddress, treasuryLamports: treasury.toString(), workerLamports: worker.toString(),
    reportedDistributedLamports: reported.toString(), paidLamports: paid.toString(), residualLamports: (reported - paid).toString() };
  const evidenceHash = await sha256(canonicalJson(evidence));
  return { evidence, evidenceHash, receipt: worker === 0n ? null : { cluster: 'mainnet-beta', sourceMint: intent.sourceMint, policyHash: intent.policyHash,
    signature, instructionPath: node.path, recipient: policy.workerAddress, amountLamports: worker.toString(), slot, commitment: 'finalized', evidenceHash } };
}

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
