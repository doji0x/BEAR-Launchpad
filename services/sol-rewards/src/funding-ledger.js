import { allocationDelta } from '../../../base44/shared/solRewards/policy.js';
import { atomic, canonicalJson, MAX_U64, requireValue, sha256 } from '../../../base44/shared/solRewards/primitives.js';
import { appendAudit } from './journal.js';
import { queueFundingReassessment } from './funding-reassessment-queue.js';

// Internal only: the indexer obtains assessments from authenticated RPC
// execution. Never accept a certificate/qualified amount from an HTTP body.
export async function recordFundingAssessment(client, { receiptId, payout, assessment, correlationId }) {
  const e=assessment.evidence, hash=assessment.evidenceHash;
  requireValue(e.schemaVersion===1 && e.cluster===payout.evidence.cluster && e.slot===payout.evidence.slot && e.method==='atomic-creator-sweeps/v1' && e.spendable===false && e.payoutEvidenceHash===payout.evidenceHash &&
    e.sourceMint===payout.evidence.sourceMint && e.policyHash===payout.evidence.policyHash && e.signature===payout.evidence.signature && e.instructionPath===payout.evidence.instructionPath &&
    hash===await sha256(canonicalJson(e)),'INVALID_FUNDING_ASSESSMENT');
  const qualified=atomic(e.qualifiedWorkerLamports,{ max: MAX_U64 }), held=atomic(e.heldWorkerLamports,{ max: MAX_U64 });
  requireValue(qualified>=0n && held>=0n && qualified+held===BigInt(payout.evidence.workerLamports),'INVALID_FUNDING_ASSESSMENT');
  const { rows: [certified] }=await client.query('SELECT assessment_hash FROM sol_rewards.funding_certificates WHERE receipt_id=$1',[receiptId]);
  // Missing or changed metadata on a later replay must not downgrade an
  // already-positive certificate to a new "held" observation either.
  requireValue(!certified || certified.assessment_hash===hash,'FUNDING_CERTIFICATE_CONFLICT');
  await client.query(`INSERT INTO sol_rewards.funding_assessments(assessment_hash,receipt_id,qualified_worker_lamports,method,evidence)
    VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`,[hash,receiptId,e.qualifiedWorkerLamports,e.method,e]);
  const { rows: [saved] }=await client.query('SELECT receipt_id,evidence FROM sol_rewards.funding_assessments WHERE assessment_hash=$1',[hash]);
  requireValue(saved?.receipt_id===receiptId && canonicalJson(saved.evidence)===canonicalJson(e),'FUNDING_ASSESSMENT_CONFLICT');
  const aggregate=`${e.cluster}:${e.sourceMint}`, fields={ sourceMint: e.sourceMint,policyHash: e.policyHash,receiptId,evidenceHash: hash };
  if (qualified===0n) {
    await appendAudit(client,aggregate,'funding.held',{ ...fields,amountLamports: e.heldWorkerLamports,reasonCode: e.reason },{ correlationId });
    await queueFundingReassessment(client,{ receiptId,sourceMint: e.sourceMint,policyHash: e.policyHash,correlationId });
    return;
  }
  const inserted=await client.query(`INSERT INTO sol_rewards.funding_certificates(receipt_id,assessment_hash,qualified_worker_lamports)
    VALUES($1,$2,$3) ON CONFLICT DO NOTHING RETURNING receipt_id`,[receiptId,hash,e.qualifiedWorkerLamports]);
  if (!inserted.rowCount) {
    const { rows: [previous] }=await client.query('SELECT assessment_hash FROM sol_rewards.funding_certificates WHERE receipt_id=$1',[receiptId]);
    requireValue(previous?.assessment_hash===hash,'FUNDING_CERTIFICATE_CONFLICT');
    return;
  }
  await client.query('INSERT INTO sol_rewards.qualified_coin_state(cluster,source_mint) VALUES($1,$2) ON CONFLICT DO NOTHING',[e.cluster,e.sourceMint]);
  const { rows: [state] }=await client.query('SELECT worker_qualified::text FROM sol_rewards.qualified_coin_state WHERE cluster=$1 AND source_mint=$2 FOR UPDATE',[e.cluster,e.sourceMint]);
  const delta=allocationDelta(state.worker_qualified,e.qualifiedWorkerLamports);
  await appendAudit(client,aggregate,'funding.qualified',{ ...fields,amountLamports: e.qualifiedWorkerLamports,heldLamports: e.heldWorkerLamports },{ correlationId });
  for (const purpose of ['official','child','operations']) {
    if (delta[purpose]==='0') continue;
    await client.query('INSERT INTO sol_rewards.qualified_ledger_entries(entry_id,receipt_id,purpose,amount_lamports) VALUES($1,$2,$3,$4)',[crypto.randomUUID(),receiptId,purpose,delta[purpose]]);
    await appendAudit(client,aggregate,'allocation.qualified',{ sourceMint: e.sourceMint,policyHash: e.policyHash,receiptId,amountLamports: delta[purpose],purpose },{ correlationId });
  }
  await client.query('UPDATE sol_rewards.qualified_coin_state SET worker_qualified=$3,rounding_dust=$4 WHERE cluster=$1 AND source_mint=$2',[e.cluster,e.sourceMint,delta.total,Number(delta.dust)]);
}
