import { PublicKey,SystemProgram } from '@solana/web3.js';
import { TOKEN_PROGRAM_ID,NATIVE_MINT,getAssociatedTokenAddressSync } from '@solana/spl-token';
import { canonicalJson,requireValue,RewardError,sha256 } from '../../../base44/shared/solRewards/primitives.js';
import { finalizedTransaction,instructionIs,instructionAccounts } from './chain-evidence.js';
import { cashSource,cashAudit } from './cash-common.js';
import { verifyCashTransaction,exactBalance } from './cash-proof.js';
import { verifyRewardTransaction } from './reward-proof.js';
import { workerApprovalQuery,validateWorkerApproval } from './worker-builder.js';
import { restoreLookupTables } from './launch-registry.js';
import { readLockedAccounts } from './lock-proof.js';

const descendant=(n,parent)=>n.parent===parent||Boolean(n.parent&&descendant(n.parent,parent));
function tokenTransfer(n,program,mint,decimals) {
  if(!n.committed||n.programId!==program)return null;
  if(n.data.length===9&&n.data[0]===3&&n.accounts.length===3)return {from:n.accounts[0],to:n.accounts[1],authority:n.accounts[2],amount:n.data.readBigUInt64LE(1)};
  if(n.data.length===10&&n.data[0]===12&&n.accounts.length===4){requireValue(n.accounts[1]===mint&&n.data[9]===decimals,'SETTLEMENT_TOKEN_MISMATCH');return {from:n.accounts[0],to:n.accounts[2],authority:n.accounts[3],amount:n.data.readBigUInt64LE(1)};}
  return null;
}
function tokenBalance(chain,which,account,terms) {
  const list=chain.tx.meta[which];requireValue(Array.isArray(list),'TOKEN_BALANCE_HISTORY_REQUIRED');
  const index=chain.keys.indexOf(account),items=list.filter(x=>x.accountIndex===index);
  if(!items.length&&which==='preTokenBalances'&&terms.createBaseAta&&chain.pre[index]===0n)return 0n;
  requireValue(items.length===1&&items[0].mint===terms.targetMint&&items[0].owner===terms.workerAddress&&items[0].programId===terms.tokenProgram&&
    items[0].uiTokenAmount?.decimals===terms.decimals&&/^(0|[1-9][0-9]*)$/.test(items[0].uiTokenAmount.amount),'TOKEN_BALANCE_HISTORY_REQUIRED');
  return BigInt(items[0].uiTokenAmount.amount);
}
// Inputs are immutable approval/reservation rows, not arbitrary payout claims.
// RPC execution metadata is trusted; missing frames/balances hold the reservation.
export async function proveWorkerSettlement({connection,row,source,signature,slot}) {
  const approved=await validateWorkerApproval(row,source),chain=await finalizedTransaction(connection,signature,slot),{tx,keys,pre,post,nodes}=chain,t=row.terms;
  requireValue(row.signature===signature&&row.message_hash===chain.messageHash&&Buffer.from(chain.signed.serialize()).toString('base64')===row.transaction_base64&&
    await sha256(row.transaction_base64)===row.transaction_hash&&tx.slot>=Number(row.prepared_slot),'SIGNED_WORKER_TRANSACTION_MISMATCH');
  const savedKeys=approved.message.getAccountKeys({addressLookupTableAccounts:restoreLookupTables(row.lookup_tables)}).keySegments().flat().map(k=>k.toBase58());
  requireValue(canonicalJson(savedKeys)===canonicalJson(keys)&&keys[0]===row.worker_address&&source.program_pins.every(pin=>BigInt(tx.slot)>BigInt(pin.deploymentSlot)),'HISTORICAL_DEPLOYMENT_UNPROVEN');
  await readLockedAccounts(connection,{intent:source.intent,policy:source.manifest,programPins:source.program_pins,minimumSlot:tx.slot,allowZeroSupply:true});
  const fee=exactBalance(tx.meta.fee);requireValue(fee>0n&&fee<=BigInt(row.fee_ceiling_lamports),'TRANSACTION_FEE_LIMIT');
  let principal=0n,rent=0n,gross=0n,burned=0n;
  if(tx.meta.err!==null){
    requireValue(pre[0]-post[0]===fee&&pre.every((n,i)=>i===0||n===post[i]),'FAILED_TRANSACTION_BALANCE_MISMATCH');
  }else if(row.purpose==='collection'){
    const verified=await verifyRewardTransaction({connection,intent:source.intent,policy:source.manifest,programPins:source.program_pins,
      launchSignature:source.launch_signature,launchSlot:source.launch_slot,signature,expectedSlot:String(tx.slot)});
    requireValue(verified.distributions.length===1,'COLLECTION_PAYOUT_REQUIRED');
    gross=BigInt(verified.distributions[0].evidence.workerLamports);
    rent=pre[0]-post[0]+gross-fee;
  }else{
    const pool=t.venue==='pool',buys=nodes.filter(n=>n.depth===1&&instructionIs(n,'buyV2',pool));
    requireValue(buys.length===1&&buys[0].committed,'BUY_EXECUTION_REQUIRED');const buy=buys[0],a=instructionAccounts(buy,'buyV2',pool);
    const ata=getAssociatedTokenAddressSync(new PublicKey(t.targetMint),new PublicKey(t.workerAddress),false,new PublicKey(t.tokenProgram)).toBase58();
    requireValue(a.baseMint===t.targetMint&&a.user===t.workerAddress&&a.baseTokenProgram===t.tokenProgram&&a.quoteMint===NATIVE_MINT.toBase58()&&a.quoteTokenProgram===TOKEN_PROGRAM_ID.toBase58()&&
      (pool?a.userBaseTokenAccount:a.associatedBaseUser)===ata&&buy.data.readBigUInt64LE(8).toString()===t.tokenUnits&&buy.data.readBigUInt64LE(16).toString()===t.maxQuoteLamports&&
      (pool?buy.data.length===24:buy.data.length===25&&buy.data[24]===0),'BUY_TERMS_MISMATCH');
    const burns=nodes.filter(n=>n.programId===t.tokenProgram&&n.data[0]===15);
    requireValue(burns.length===1&&burns[0].depth===1&&burns[0].committed&&burns[0].data.length===10&&burns[0].data[9]===t.decimals&&
      canonicalJson(burns[0].accounts)===canonicalJson([ata,t.targetMint,t.workerAddress])&&burns[0].data.readBigUInt64LE(1).toString()===t.tokenUnits&&Number(burns[0].path)>Number(buy.path),'BURN_EXECUTION_REQUIRED');
    burned=BigInt(t.tokenUnits);let bought=0n;
    for(const n of nodes.filter(n=>descendant(n,buy))){
      const base=n.accounts[0]===(pool?a.poolBaseTokenAccount:a.associatedBaseBondingCurve)?tokenTransfer(n,t.tokenProgram,t.targetMint,t.decimals):null;
      if(base){requireValue(base.from===(pool?a.poolBaseTokenAccount:a.associatedBaseBondingCurve)&&base.to===ata&&base.authority===(pool?a.pool:a.bondingCurve),'UNEXPECTED_BASE_TRANSFER');bought+=base.amount;}
      if(pool){
        const quote=n.accounts[0]===a.userQuoteTokenAccount?tokenTransfer(n,TOKEN_PROGRAM_ID.toBase58(),NATIVE_MINT.toBase58(),9):null;
        // For legacy SPL base, disambiguate transfers using their source ATA.
        if(quote&&quote.from===a.userQuoteTokenAccount){requireValue(quote.authority===t.workerAddress&&[a.poolQuoteTokenAccount,a.buybackFeeRecipient].includes(quote.to),'UNEXPECTED_QUOTE_TRANSFER');principal+=quote.amount;}
      }else if(n.committed&&n.programId===SystemProgram.programId.toBase58()&&n.accounts[0]===t.workerAddress){
        requireValue(n.data.length>=4,'UNEXPECTED_WORKER_DEBIT');
        if(n.data.readUInt32LE(0)===2&&n.data.length===12&&[a.bondingCurve,a.creatorVault,a.feeRecipient,a.buybackFeeRecipient].includes(n.accounts[1]))principal+=n.data.readBigUInt64LE(4);
        else requireValue(n.accounts[1]===a.userVolumeAccumulator,'UNEXPECTED_WORKER_DEBIT');
      }
    }
    requireValue(bought===burned&&burned>0n&&tokenBalance(chain,'preTokenBalances',ata,t)===tokenBalance(chain,'postTokenBalances',ata,t),'BOUGHT_BURNED_MISMATCH');
    if(pool){const q=keys.indexOf(a.userQuoteTokenAccount);requireValue(q>=0&&pre[q]===0n&&post[q]===0n,'WSOL_CLOSURE_REQUIRED');}
    requireValue(principal>0n&&principal<=BigInt(t.maxQuoteLamports)&&principal<=BigInt(row.principal_lamports),'SETTLEMENT_PRINCIPAL_LIMIT');
    rent=pre[0]-post[0]-principal-fee;
  }
  requireValue(rent>=0n&&rent<=BigInt(row.rent_ceiling_lamports),'SETTLEMENT_RENT_LIMIT');
  const outcome=tx.meta.err===null?'succeeded':'failed';
  const settlement={schemaVersion:1,method:'signed-worker-settlement/v1',attemptId:row.attempt_id,reservationId:row.reservation_id,sourceMint:row.source_mint,workerAddress:row.worker_address,
    purpose:row.purpose,targetMint:row.target_mint,signature,slot:String(tx.slot),messageHash:chain.messageHash,outcome,principalLamports:String(principal),feeLamports:String(fee),rentLamports:String(rent),grossCreditLamports:String(gross),burnedUnits:String(burned)};
  const settlementHash=await sha256(canonicalJson(settlement));
  const evidence={schemaVersion:2,method:'worker-settlement-cash/v1',cluster:'mainnet-beta',workerAddress:row.worker_address,signature,slot:String(tx.slot),messageHash:chain.messageHash,
    preLamports:String(pre[0]),postLamports:String(post[0]),creditLamports:String(gross),debitLamports:String(principal+fee+rent),failed:outcome==='failed',settlementHash};
  return {evidence,evidenceHash:await sha256(canonicalJson(evidence)),settlement,settlementHash,row,tx};
}
export async function verifyObservedCash(pool,connection,input) {
  try{return await verifyCashTransaction(connection,input);}catch(error){
    if(!(error instanceof RewardError)||error.code!=='UNRECONCILED_WORKER_SIGNATURE')throw error;
    const {rows:[row]}=await pool.query(`${workerApprovalQuery} JOIN sol_rewards.worker_signed_transactions w USING(attempt_id)
      WHERE w.signature=$1 AND a.worker_address=$2`,[input.signature,input.workerAddress]);
    requireValue(row,'UNRECONCILED_WORKER_SIGNATURE');
    // Explicit selection avoids duplicate message_hash fields hiding disagreement.
    const {rows:[signed]}=await pool.query('SELECT * FROM sol_rewards.worker_signed_transactions WHERE attempt_id=$1',[row.attempt_id]);
    requireValue(signed.message_hash===row.message_hash,'SIGNED_WORKER_TRANSACTION_MISMATCH');
    return proveWorkerSettlement({connection,row:{...row,...signed},source:await cashSource(pool,row.source_mint),signature:input.signature,slot:input.slot});
  }
}
export async function recordWorkerSettlement(client,proof,correlationId) {
  if(!proof.settlement)return;
  const e=proof.settlement,r=proof.row;
  await client.query(`INSERT INTO sol_rewards.worker_settlements(attempt_id,reservation_id,worker_address,source_mint,purpose,signature,outcome,principal_lamports,fee_lamports,rent_lamports,gross_credit_lamports,burned_units,target_mint,evidence_hash,evidence)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,[e.attemptId,e.reservationId,e.workerAddress,e.sourceMint,e.purpose,e.signature,e.outcome,e.principalLamports,e.feeLamports,e.rentLamports,e.grossCreditLamports,e.burnedUnits,e.targetMint,proof.settlementHash,e]);
  const changed=await client.query("UPDATE sol_rewards.cash_reservation_state SET status='settled' WHERE reservation_id=$1 AND status='frozen' RETURNING reservation_id",[e.reservationId]);requireValue(changed.rowCount===1,'CASH_STATE_TRANSITION');
  await client.query('UPDATE sol_rewards.worker_attempt_state SET outcome=$2,lease_owner=NULL,lease_until=NULL WHERE attempt_id=$1',[e.attemptId,e.outcome]);
  await cashAudit(client,r,'worker.settled',{attemptId:e.attemptId,reservationId:e.reservationId,evidenceHash:proof.settlementHash,amountLamports:e.principalLamports,feeLamports:e.feeLamports,rentLamports:e.rentLamports,settlementOutcome:e.outcome,burnedUnits:e.burnedUnits},correlationId);
}
