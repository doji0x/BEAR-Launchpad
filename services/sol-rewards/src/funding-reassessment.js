import { canonicalJson, requireValue, RewardError, uuid } from '../../../base44/shared/solRewards/primitives.js';
import { verificationFailure } from '../../../base44/shared/solRewards/verificationFailure.js';
import { transaction } from './database.js';
import { appendAudit } from './journal.js';
import { verifyRewardTransaction } from './reward-proof.js';
import { recordFundingAssessment } from './funding-ledger.js';
import { queueFundingReassessment } from './funding-reassessment-queue.js';

const receiptQuery = `SELECT r.*,d.evidence AS payout_evidence FROM sol_rewards.receipts r
  JOIN sol_rewards.distribution_proofs d ON d.worker_receipt_id=r.receipt_id WHERE r.receipt_id=$1`;
const fields = receipt => ({ sourceMint: receipt.source_mint, policyHash: receipt.policy_hash, receiptId: receipt.receipt_id });
const aggregate = receipt => `mainnet-beta:${receipt.source_mint}`;
const certificate = async (client, receiptId) => (await client.query('SELECT assessment_hash FROM sol_rewards.funding_certificates WHERE receipt_id=$1', [receiptId])).rows[0];

// Private worker API. No caller-supplied amounts, evidence, verifier callbacks,
// signing keys or rewind cursor. Every recheck uses the real chain verifier.
export function createFundingReassessment({ pool, connection, leaseSeconds = 60 }) {
  requireValue(Number.isSafeInteger(leaseSeconds) && leaseSeconds >= 10 && leaseSeconds <= 300, 'INVALID_LEASE');
  // Only exceptions from these actual provider calls are retryable RPC errors.
  // Decoder/storage/program failures must not be mislabeled as network outages.
  const rpc = Object.fromEntries(['getGenesisHash','getTransaction','getMultipleAccountsInfoAndContext'].map(method => [method, async (...args) => {
    try { return await connection[method](...args); } catch { throw new RewardError('RPC_READ_FAILED'); }
  }]));
  return {
    async backfill({ limit = 100, correlationId = crypto.randomUUID() } = {}) {
      requireValue(Number.isSafeInteger(limit) && limit >= 1 && limit <= 1000, 'INVALID_PAGE_SIZE'); uuid(correlationId);
      return transaction(pool, async client => {
        // Bounded discovery for held receipts predating migration 006. The
        // unique job key makes concurrent/restarted batches harmless.
        const { rows } = await client.query(`SELECT r.receipt_id,r.source_mint,r.policy_hash FROM sol_rewards.receipts r
          JOIN sol_rewards.reward_sources s ON s.cluster=r.cluster AND s.source_mint=r.source_mint AND s.policy_hash=r.policy_hash
          WHERE NOT EXISTS (SELECT 1 FROM sol_rewards.funding_certificates c WHERE c.receipt_id=r.receipt_id)
            AND NOT EXISTS (SELECT 1 FROM sol_rewards.funding_reassessment_jobs j WHERE j.receipt_id=r.receipt_id)
          ORDER BY r.created_at,r.receipt_id LIMIT $1`, [limit]);
        let queued = 0;
        for (const receipt of rows) queued += await queueFundingReassessment(client,{ ...fields(receipt),correlationId });
        return { status: 'backfilled', queued, spendable: false };
      });
    },

    async request({ receiptId, requestId, correlationId = crypto.randomUUID() }) {
      uuid(receiptId); uuid(requestId); uuid(correlationId);
      return transaction(pool, async client => {
        const { rows: [receipt] } = await client.query(receiptQuery, [receiptId]);
        requireValue(receipt, 'REASSESSMENT_RECEIPT_REQUIRED');
        await queueFundingReassessment(client, { ...fields(receipt), correlationId });
        const { rows: [job] } = await client.query('SELECT * FROM sol_rewards.funding_reassessment_jobs WHERE receipt_id=$1 FOR UPDATE', [receiptId]);
        const inserted = await client.query(`INSERT INTO sol_rewards.funding_reassessment_requests(request_id,receipt_id)
          VALUES($1,$2) ON CONFLICT DO NOTHING RETURNING request_id`, [requestId,receiptId]);
        const { rows: [saved] } = await client.query('SELECT receipt_id FROM sol_rewards.funding_reassessment_requests WHERE request_id=$1', [requestId]);
        requireValue(saved?.receipt_id === receiptId, 'REASSESSMENT_REQUEST_CONFLICT');
        if (!inserted.rowCount) return { status: 'duplicate', advanced: false };
        requireValue(!await certificate(client,receiptId), 'FUNDING_ALREADY_QUALIFIED');
        // An operator retry cannot steal active work. A different request ID
        // may reopen a held/blocked result after archive or configuration repair.
        requireValue(['blocked','complete','ready'].includes(job.state), 'REASSESSMENT_ALREADY_ACTIVE');
        await client.query(`UPDATE sol_rewards.funding_reassessment_jobs SET state='ready',attempt_count=0,
          lease_epoch=lease_epoch+1,lease_until=NULL,retry_after=clock_timestamp() WHERE receipt_id=$1`, [receiptId]);
        await appendAudit(client,aggregate(receipt),'funding.reassessment_requested',{ ...fields(receipt),requestId },{ correlationId });
        return { status: 'queued', advanced: true };
      });
    },

    async step({ receiptId, correlationId = crypto.randomUUID() } = {}) {
      if (receiptId !== undefined) uuid(receiptId); uuid(correlationId);
      const claimed = await transaction(pool, async client => {
        const { rows: [job] } = await client.query(`SELECT * FROM sol_rewards.funding_reassessment_jobs
          WHERE ($1::uuid IS NULL OR receipt_id=$1) AND
            ((state IN ('ready','waiting') AND retry_after<=clock_timestamp()) OR (state='leased' AND lease_until<=clock_timestamp()))
          ORDER BY retry_after,receipt_id FOR UPDATE SKIP LOCKED LIMIT 1`, [receiptId ?? null]);
        if (!job) return null;
        const { rows: [receipt] } = await client.query(receiptQuery, [job.receipt_id]);
        requireValue(receipt, 'REASSESSMENT_RECEIPT_REQUIRED');
        // A crash after the final claim cannot trigger unlimited RPC attempts.
        // Keep it blocked for explicit review; no financial credit is assumed.
        if (job.attempt_count >= 5) {
          await client.query("UPDATE sol_rewards.funding_reassessment_jobs SET state='blocked',lease_until=NULL WHERE receipt_id=$1", [job.receipt_id]);
          await finishAttempt(client, receipt, job.lease_epoch, 'blocked', null,
            verificationFailure(new RewardError('REASSESSMENT_RETRY_LIMIT')), correlationId);
          return { blocked: true };
        }
        const { rows: [lease] } = await client.query(`UPDATE sol_rewards.funding_reassessment_jobs SET state='leased',
          lease_epoch=lease_epoch+1,attempt_count=attempt_count+1,lease_until=clock_timestamp()+($2::int * interval '1 second')
          WHERE receipt_id=$1 RETURNING *`, [job.receipt_id,leaseSeconds]);
        await appendAudit(client,aggregate(receipt),'funding.reassessment_started',
          { ...fields(receipt),leaseEpoch: lease.lease_epoch,attemptCount: lease.attempt_count.toString() },{ correlationId });
        return { receipt,lease };
      });
      if (!claimed) return { status: 'idle', advanced: false };
      if (claimed.blocked) return { status: 'blocked', advanced: true };
      const { receipt,lease } = claimed;
      let payout, assessment, diagnostic;
      // Certificate presence is checked again under the lease before crediting.
      const existing = await certificate(pool,receipt.receipt_id);
      if (!existing) {
        const { rows: [source] } = await pool.query('SELECT * FROM sol_rewards.reward_sources WHERE cluster=$1 AND source_mint=$2', [receipt.cluster,receipt.source_mint]);
        try {
          requireValue(source && source.policy_hash === receipt.policy_hash, 'REWARD_SOURCE_MISMATCH');
          const verified = await verifyRewardTransaction({ connection: rpc,intent: source.intent,policy: source.manifest,programPins: source.program_pins,
            launchSignature: source.launch_signature,launchSlot: source.launch_slot,signature: receipt.signature,expectedSlot: receipt.finalized_slot });
          const index = verified.distributions.findIndex(proof => proof.evidence.instructionPath === receipt.instruction_path);
          payout = verified.distributions[index]; assessment = verified.fundingAssessments?.[index];
          requireValue(payout && assessment && payout.evidenceHash === receipt.evidence_hash &&
            canonicalJson(payout.evidence) === canonicalJson(receipt.payout_evidence), 'DISTRIBUTION_PROOF_CONFLICT');
        } catch (error) { diagnostic = verificationFailure(error); }
      }
      return transaction(pool, async client => {
        const { rows: [current] } = await client.query(`SELECT *,lease_until>clock_timestamp() AS lease_live
          FROM sol_rewards.funding_reassessment_jobs WHERE receipt_id=$1 FOR UPDATE`, [receipt.receipt_id]);
        if (current.state !== 'leased' || current.lease_epoch !== lease.lease_epoch || !current.lease_live) return { status: 'stale', advanced: false };
        let outcome, evidenceHash;
        const saved = await certificate(client,receipt.receipt_id);
        if (saved) { outcome = 'already_qualified'; evidenceHash = saved.assessment_hash; }
        else if (diagnostic) outcome = diagnostic.retryClass === 'retry_rpc' && current.attempt_count < 5 ? 'retry' : 'blocked';
        else {
          await recordFundingAssessment(client,{ receiptId: receipt.receipt_id,payout,assessment,correlationId });
          outcome = BigInt(assessment.evidence.qualifiedWorkerLamports) > 0n ? 'qualified' : 'held';
          evidenceHash = assessment.evidenceHash;
        }
        const state = outcome === 'retry' ? 'waiting' : outcome === 'blocked' ? 'blocked' : 'complete';
        await finishAttempt(client,receipt,lease.lease_epoch,outcome,evidenceHash,diagnostic,correlationId);
        await client.query(`UPDATE sol_rewards.funding_reassessment_jobs SET state=$2,lease_until=NULL,
          retry_after=clock_timestamp()+($3::int * interval '1 second') WHERE receipt_id=$1`,
        [receipt.receipt_id,state,Math.min(3600,30 * 2 ** (current.attempt_count-1))]);
        return { status: outcome, advanced: true, spendable: false };
      });
    },
  };
}

async function finishAttempt(client,receipt,epoch,outcome,evidenceHash,diagnostic,correlationId) {
  const failed = ['retry','blocked'].includes(outcome);
  await client.query(`INSERT INTO sol_rewards.funding_reassessment_attempts
    (receipt_id,lease_epoch,outcome,assessment_hash,verification_reason,retry_class) VALUES($1,$2,$3,$4,$5,$6)`,
  [receipt.receipt_id,epoch,outcome,failed ? null : evidenceHash,failed ? diagnostic.verificationReason : null,failed ? diagnostic.retryClass : null]);
  await appendAudit(client,aggregate(receipt),'funding.reassessment_finished',
    { ...fields(receipt),leaseEpoch: epoch,assessmentOutcome: outcome,...(failed ? diagnostic : { evidenceHash }) },{ correlationId });
}
