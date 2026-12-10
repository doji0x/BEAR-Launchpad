import { createRequire } from 'node:module';
import { atomic, canonicalJson, MAX_U64, requireValue, RewardError, sha256 } from '../../../base44/shared/solRewards/primitives.js';
import { pump } from './pump-adapter.js';
const require = createRequire(import.meta.url);
const { PublicKey, ComputeBudgetProgram, SystemProgram } = require('@solana/web3.js');
const { NATIVE_MINT, TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync } = require('@solana/spl-token');
const key = value => new PublicKey(value);
const same = (node, ix) => node.programId === ix.programId.toBase58() && node.data.equals(ix.data) && canonicalJson(node.accounts) === canonicalJson(ix.keys.map(k => k.pubkey.toBase58()));
const prefix = Buffer.from('e445a52e51cb9a1d','hex');
const min = (a,b) => a < b ? a : b;
const knownFailures = new Set(['UNSUPPORTED_COLLECTION','AMBIGUOUS_FUNDING_EVENT','INVALID_FUNDING_EVENT','INVALID_FUNDING_TRANSFER',
  'UNSUPPORTED_FUNDING_TRANSFER','POOL_FEE_TRANSFER_REQUIRED','POOL_FEE_TRANSFER_MISMATCH','POOL_FORWARD_REQUIRED',
  'FUNDING_BALANCES_REQUIRED','UNSAFE_FUNDING_BALANCE','FUNDING_TOTAL_MISMATCH','FUNDING_VAULT_OUTFLOW']);

function sweepEvent(node, { amm, mint, config, payer }) {
  const program = amm ? pump.getPumpAmmProgram(null) : pump.getPumpProgram(null);
  const name = amm ? 'sweepPoolFeeEvent' : 'sweepBondingCurveFeeEvent';
  const discriminator = Buffer.concat([prefix,Buffer.from(program.idl.events.find(e => e.name === name).discriminator)]);
  const candidates = node.children.filter(n => n.programId === node.programId && n.data.subarray(0,16).equals(discriminator));
  // Empty sweeps may emit nothing. No event contributes zero proven fees.
  if (!candidates.length) return { amount: 0n, event: null };
  requireValue(candidates.length === 1,'AMBIGUOUS_FUNDING_EVENT');
  const eventNode = candidates[0], authority = amm ? pump.PUMP_AMM_EVENT_AUTHORITY_PDA : pump.PUMP_EVENT_AUTHORITY_PDA;
  requireValue(eventNode.committed && !eventNode.children.length && canonicalJson(eventNode.accounts) === canonicalJson([authority.toBase58()]),'INVALID_FUNDING_EVENT');
  const body = eventNode.data.subarray(16);
  requireValue(body.length === (amm ? 177 : 145),'INVALID_FUNDING_EVENT');
  const event = program.coder.types.decode(name,body);
  requireValue(program.coder.types.encode(name,event).equals(body) && event.bucket === 1 && [PublicKey.default,NATIVE_MINT].some(q => event.quoteMint.equals(q)),'INVALID_FUNDING_EVENT');
  if (amm) requireValue(event.baseMint.equals(mint) && event.pool.equals(pump.canonicalPumpPoolPdaWithQuote(mint,NATIVE_MINT)) && event.recipient.equals(pump.ammCreatorVaultPda(config)) && event.payer.equals(payer),'INVALID_FUNDING_EVENT');
  else requireValue(event.mint.equals(mint) && event.bondingCurve.equals(pump.bondingCurvePda(mint)) && event.recipient.equals(pump.creatorVaultPda(config)),'INVALID_FUNDING_EVENT');
  return { amount: atomic(event.amount.toString(),{ max: MAX_U64 }), event: { instructionPath: eventNode.path, dataBase64: eventNode.data.toString('base64') } };
}

function systemFunding(ix) {
  requireValue(ix.data.length >= 4,'INVALID_FUNDING_TRANSFER');
  const type = ix.data.readUInt32LE(0);
  if (type === 2) { requireValue(ix.data.length === 12 && ix.accounts.length === 2,'INVALID_FUNDING_TRANSFER'); return { from: ix.accounts[0],to: ix.accounts[1],amount: ix.data.readBigUInt64LE(4) }; }
  if (type === 0) { requireValue(ix.data.length === 52 && ix.accounts.length === 2,'INVALID_FUNDING_TRANSFER'); return { from: ix.accounts[0],to: ix.accounts[1],amount: ix.data.readBigUInt64LE(4) }; }
  requireValue(type===1 && ix.data.length===36 && ix.accounts.length===1 || type===8 && ix.data.length===12 && ix.accounts.length===1,'UNSUPPORTED_FUNDING_TRANSFER'); // assign/allocate move no lamports
  return null;
}

function poolFeeBound({ tx, nodes, sweep, consolidation, eventAmount, mint, config }) {
  if (eventAmount === 0n) return { amount: 0n, evidence: null };
  const authority = pump.ammCreatorVaultPda(config).toBase58();
  const ata = getAssociatedTokenAddressSync(NATIVE_MINT,key(authority),true,TOKEN_PROGRAM_ID).toBase58();
  const pool = pump.canonicalPumpPoolPdaWithQuote(mint,NATIVE_MINT);
  const poolAta = getAssociatedTokenAddressSync(NATIVE_MINT,pool,true,TOKEN_PROGRAM_ID).toBase58();
  const vault = pump.creatorVaultPda(config).toBase58();
  const tokenTransfers = sweep.children.filter(n => n.committed && n.programId === TOKEN_PROGRAM_ID.toBase58() && [3,12].includes(n.data[0]));
  requireValue(tokenTransfers.length === 1,'POOL_FEE_TRANSFER_REQUIRED');
  const token = tokenTransfers[0], checked = token.data[0] === 12;
  requireValue(!token.children.length && token.data.length === (checked ? 10 : 9) && token.accounts.length === (checked ? 4 : 3) && token.accounts[0] === poolAta && token.accounts[checked ? 2 : 1] === ata &&
    token.accounts[checked ? 3 : 2] === pool.toBase58() && token.data.readBigUInt64LE(1) === eventAmount && (!checked || token.accounts[1] === NATIVE_MINT.toBase58() && token.data[9] === 9),'POOL_FEE_TRANSFER_MISMATCH');
  const forwards = consolidation.children.filter(n => n.committed && n.programId === SystemProgram.programId.toBase58() && n.data.length === 12 && n.data.readUInt32LE(0) === 2 && n.accounts[0] === authority && n.accounts[1] === vault);
  requireValue(forwards.length === 1 && !forwards[0].children.length && forwards[0].accounts.length === 2,'POOL_FORWARD_REQUIRED');
  const forwarded = forwards[0].data.readBigUInt64LE(4);
  const keys = tx.transaction.message.getAccountKeys({ accountKeysFromLookups: tx.meta.loadedAddresses ?? { writable: [],readonly: [] } });
  const all = keys.keySegments().flat().map(k => k.toBase58());
  requireValue(Array.isArray(tx.meta.preBalances) && tx.meta.preBalances.length === all.length,'FUNDING_BALANCES_REQUIRED');
  const opening = [authority,ata].map(address => {
    const value = tx.meta.preBalances[all.indexOf(address)];
    // web3 parses native RPC balances as numbers. Unsafe values must be held;
    // never recover guessed low bits by converting a rounded Number to BigInt.
    requireValue(Number.isSafeInteger(value) && value >= 0,'UNSAFE_FUNDING_BALANCE');
    return { address,lamports: value.toString() };
  });
  const protectedAccounts = new Set([authority,ata]);
  let externalFunding = 0n;
  const inputs = [];
  for (const node of nodes) {
    if (!node.committed || node.programId !== SystemProgram.programId.toBase58() || !node.accounts.some(a => protectedAccounts.has(a))) continue;
    const transfer = systemFunding(node);
    if (transfer && protectedAccounts.has(transfer.to) && !protectedAccounts.has(transfer.from)) {
      externalFunding += transfer.amount;
      inputs.push({ instructionPath: node.path, from: transfer.from,to: transfer.to,amountLamports: transfer.amount.toString() });
    }
  }
  // Treat ALL opening lamports (including refundable rent) and fresh external
  // funding as unclassified. Only the remaining forward can be from this sweep.
  // This intentionally under-qualifies; subsequent provenance work may release
  // held funds with additional immutable evidence, never by editing this proof.
  const unknown = opening.reduce((total,p) => total+BigInt(p.lamports),externalFunding);
  const amount = min(eventAmount,forwarded > unknown ? forwarded-unknown : 0n);
  return { amount,evidence: { tokenInstructionPath: token.path,forwardInstructionPath: forwards[0].path,
    forwardedLamports: forwarded.toString(),openingBalances: opening,externalInputs: inputs,externalFundingLamports: externalFunding.toString() } };
}

// Invoked only on a transaction already authenticated by reward-proof.js. This
// narrow certificate proves a conservative subset of fees swept and paid in a
// single isolated collection; it is not a full historical vault reconciliation.
export async function assessCollectionFunding({ tx, nodes, intent, policy, config, distributions }) {
  const assessments = [];
  for (const proof of distributions) {
    const e = proof.evidence;
    let feeCurve = 0n, feePool = 0n, detail = null, reason = 'UNSUPPORTED_COLLECTION';
    try {
      requireValue(distributions.length === 1 && !e.instructionPath.includes('/'),'UNSUPPORTED_COLLECTION');
      const roots = nodes.filter(n => !n.parent); let start = 0;
      while (roots[start]?.programId === ComputeBudgetProgram.programId.toBase58()) {
        const data=roots[start].data;
        requireValue(start < 2 && (data[0]===2 && data.length===5 || data[0]===3 && data.length===9),'UNSUPPORTED_COLLECTION');
        start++;
      }
      const sequence = roots.slice(start);
      requireValue([2,4].includes(sequence.length) && sequence.every(n => n.committed) && sequence.at(-1).path === e.instructionPath,'UNSUPPORTED_COLLECTION');
      const mint = key(intent.sourceMint), configKey = pump.feeSharingConfigPda(mint), payer = tx.transaction.message.staticAccountKeys[0];
      const vault = pump.creatorVaultPda(configKey).toBase58();
      for (const node of nodes) {
        if (!node.committed || node.programId !== SystemProgram.programId.toBase58() || node.accounts[0] !== vault) continue;
        // The only allowed native debit of the source vault is the payout
        // already proven by reward-proof.js. No intervening rent payment,
        // transfer, allocation or assignment may consume the certified sweep.
        requireValue(node.parent?.path === e.instructionPath,'FUNDING_VAULT_OUTFLOW');
      }
      const common = { payer,mint,quoteMint: NATIVE_MINT,quoteTokenProgram: TOKEN_PROGRAM_ID };
      requireValue(same(sequence[0],await pump.PUMP_SDK.sweepCreatorFeeInstruction({ ...common,creator: configKey })),'UNSUPPORTED_COLLECTION');
      const curve = sweepEvent(sequence[0],{ amm: false,mint,config: configKey,payer });
      let pool = null, bound = null;
      if (sequence.length === 4) {
        requireValue(same(sequence[1],await pump.PUMP_SDK.sweepPoolCreatorFeeInstruction({ ...common,coinCreator: configKey })) &&
          same(sequence[2],await pump.PUMP_SDK.transferCreatorFeesToPumpV2(common)),'UNSUPPORTED_COLLECTION');
        pool = sweepEvent(sequence[1],{ amm: true,mint,config: configKey,payer });
        bound = poolFeeBound({ tx,nodes,sweep: sequence[1],consolidation: sequence[2],eventAmount: pool.amount,mint,config: configKey });
      }
      // Payout verification already rebuilt the final SDK instruction and bound
      // its event to this exact config/policy. Do not trust input totals here.
      requireValue(config.shareholders[0].address.toBase58()===policy.treasuryAddress && config.shareholders[1].address.toBase58()===policy.workerAddress,'UNSUPPORTED_COLLECTION');
      feeCurve = curve.amount; feePool = bound?.amount ?? 0n;
      requireValue(feeCurve+feePool <= BigInt(e.reportedDistributedLamports),'FUNDING_TOTAL_MISMATCH');
      detail = { curveSweep: curve.event,poolSweep: pool?.event ?? null,poolBound: bound?.evidence ?? null,
        observedPoolSweepLamports: (pool?.amount ?? 0n).toString() };
      reason = feeCurve+feePool > 0n ? 'ATOMIC_CREATOR_SWEEPS' : 'NO_PROVEN_CREATOR_FEES';
    } catch (error) {
      // An unsupported/ambiguous origin does not erase an authenticated payout.
      // Keep all of it held and emit only a bounded classification code.
      feeCurve=0n; feePool=0n; detail=null;
      reason=error instanceof RewardError && knownFailures.has(error.code) ? error.code : 'UNPROVEN_FUNDING';
    }
    const observed=BigInt(e.workerLamports), qualified=min((feeCurve+feePool)*9000n/10000n,observed);
    const evidence = { schemaVersion: 1,method: 'atomic-creator-sweeps/v1',cluster: e.cluster,sourceMint: e.sourceMint,policyHash: e.policyHash,
      signature: e.signature,instructionPath: e.instructionPath,slot: e.slot,payoutEvidenceHash: proof.evidenceHash,
      curveFeeLamports: feeCurve.toString(),poolFeeLowerBoundLamports: feePool.toString(),qualifiedWorkerLamports: qualified.toString(),
      heldWorkerLamports: (observed-qualified).toString(),reason,detail,spendable: false };
    assessments.push({ evidence,evidenceHash: await sha256(canonicalJson(evidence)) });
  }
  return assessments;
}
