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

import { createPurchaseProof } from '../../../base44/shared/solRewards/chain/purchase-proof.js';
const { provePurchase } = createPurchaseProof({ PublicKey, SystemProgram, TOKEN_PROGRAM_ID, NATIVE_MINT, getAssociatedTokenAddressSync, instructionIs, instructionAccounts });
// Inputs are immutable approval/reservation rows, not arbitrary payout claims.
// RPC execution metadata is trusted; missing frames/balances hold the reservation.
export async function proveWorkerSettlement({connection,row,source,signature,slot}) {
  const approved=await validateWorkerApproval(row,source),chain=await finalizedTransaction(connection,signature,slot),{tx,keys,pre,post}=chain,t=row.terms;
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
    ({ principal, burned } = provePurchase(chain, t, row.principal_lamports));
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
