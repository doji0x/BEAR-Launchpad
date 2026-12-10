import { verifyObservedCash } from './worker-settlement.js';
import { canonicalJson,requireValue,sha256,uuid } from '../../../base44/shared/solRewards/primitives.js';
import { transaction } from './database.js';
import { cashAudit,cashControlsHash,cashRow,cashSource,lockCash } from './cash-common.js';

import { verifyRewardTransaction } from './reward-proof.js';
import { boundedCashRpc } from './cash-rpc.js';

export async function verifyHistoryChain(pool,sourceMint,stepHash) {
  let sequence=0n,hash='0'.repeat(64);
  for(;;){
    const {rows}=await pool.query('SELECT * FROM sol_rewards.fee_history_steps WHERE source_mint=$1 AND sequence>$2 ORDER BY sequence LIMIT 500',[sourceMint,sequence.toString()]);
    requireValue(rows.length,'FEE_HISTORY_CHAIN_REQUIRED');
    for(const row of rows){
      requireValue(BigInt(row.sequence)===sequence+1n && row.previous_hash===hash && row.evidence.previousHash===hash && row.evidence.sourceMint===sourceMint &&
        row.evidence.sequence===row.sequence && row.evidence.signature===row.signature && row.evidence.slot===row.finalized_slot && await sha256(canonicalJson(row.evidence))===row.step_hash,'FEE_HISTORY_CHAIN_CORRUPTED');
      sequence++;hash=row.step_hash;if(hash===stepHash)return row;
    }
  }
}
export function createHistoricalCash({pool,connection}) {
  connection=boundedCashRpc(connection);
  return {async bind({receiptId,correlationId=crypto.randomUUID()}){
    uuid(receiptId);uuid(correlationId);
    const {rows:[receipt]}=await pool.query(`SELECT r.*,h.certificate_hash,h.step_hash,h.evidence AS certificate,h.qualified_worker_lamports,
      p.evidence AS payout,c.evidence_hash AS cash_hash FROM sol_rewards.receipts r
      JOIN sol_rewards.historical_funding_certificates h USING(receipt_id) JOIN sol_rewards.distribution_proofs p ON p.worker_receipt_id=r.receipt_id
      JOIN sol_rewards.cash_transactions c ON c.worker_address=r.recipient AND c.signature=r.signature AND c.finalized_slot=r.finalized_slot WHERE r.receipt_id=$1`,[receiptId]);
    requireValue(receipt&&BigInt(receipt.qualified_worker_lamports)>0n,'HISTORICAL_CASH_UNQUALIFIED');
    const source=await cashSource(pool,receipt.source_mint),worker=await cashRow(pool,receipt.recipient);
    requireValue(worker?.controls_hash===await cashControlsHash(source.manifest),'CASH_WORKER_POLICY_CONFLICT');
    const certificate=receipt.certificate;
    requireValue(await sha256(canonicalJson(certificate))===receipt.certificate_hash && certificate.receiptId===receiptId && certificate.sourceMint===receipt.source_mint &&
      certificate.payoutEvidenceHash===receipt.evidence_hash && certificate.stepHash===receipt.step_hash && certificate.qualifiedWorkerLamports===receipt.qualified_worker_lamports,'HISTORICAL_CERTIFICATE_CORRUPTED');
    const step=await verifyHistoryChain(pool,receipt.source_mint,receipt.step_hash);
    requireValue(step.evidence.replay.qualifications.some(q=>q.payoutEvidenceHash===receipt.evidence_hash&&q.instructionPath===receipt.instruction_path&&q.qualifiedWorkerLamports===receipt.qualified_worker_lamports),'HISTORICAL_CERTIFICATE_CORRUPTED');
    const cash=await verifyObservedCash(pool,connection,{workerAddress:receipt.recipient,signature:receipt.signature,slot:receipt.finalized_slot});
    requireValue(cash.evidenceHash===receipt.cash_hash,'CASH_TRANSACTION_CONFLICT');
    const verified=await verifyRewardTransaction({connection,intent:source.intent,policy:source.manifest,programPins:source.program_pins,launchSignature:source.launch_signature,launchSlot:source.launch_slot,signature:receipt.signature,expectedSlot:receipt.finalized_slot});
    requireValue(verified.distributions.some(p=>p.evidenceHash===receipt.evidence_hash&&canonicalJson(p.evidence)===canonicalJson(receipt.payout)),'CASH_RECEIPT_CONFLICT');
    return transaction(pool,async client=>{
      await lockCash(client,receipt.recipient);
      const {rows:[old]}=await client.query('SELECT * FROM sol_rewards.historical_cash_bindings WHERE receipt_id=$1',[receiptId]);
      if(old){requireValue(old.certificate_hash===receipt.certificate_hash,'CASH_RECEIPT_CONFLICT');return {status:'duplicate'};}
      await client.query(`INSERT INTO sol_rewards.historical_cash_bindings(receipt_id,worker_address,signature,amount_lamports,proof_hash,certificate_hash) VALUES($1,$2,$3,$4,$5,$6)`,[receiptId,receipt.recipient,receipt.signature,receipt.amount_lamports,receipt.evidence_hash,receipt.certificate_hash]);
      await cashAudit(client,{...worker,source_mint:receipt.source_mint,policy_hash:receipt.policy_hash},'cash.history_bound',{receiptId,signature:receipt.signature,amountLamports:receipt.qualified_worker_lamports,evidenceHash:receipt.certificate_hash},correlationId);
      return {status:'bound',executable:false};
    });
  }};
}
