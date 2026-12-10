import { verifyObservedCash } from './worker-settlement.js';
import { address, canonicalJson, requireValue, sha256, signature as checkSignature, uuid } from '../../../base44/shared/solRewards/primitives.js';
import { transaction } from './database.js';
import { cashAudit, cashControlsHash, cashRow, cashSource, lockCash } from './cash-common.js';
import { verifyOperatingSeed } from './cash-proof.js';
import { verifyRewardTransaction } from './reward-proof.js';
import { boundedCashRpc } from './cash-rpc.js';

export function createCashCredits({ pool,connection }) {
  connection=boundedCashRpc(connection);
  return {
    async bindReward({ receiptId,correlationId = crypto.randomUUID() }) {
      uuid(receiptId); uuid(correlationId);
      const { rows: [receipt] } = await pool.query(`SELECT r.*,p.evidence,c.evidence_hash AS cash_hash,c.message_hash,
        f.assessment_hash FROM sol_rewards.receipts r JOIN sol_rewards.distribution_proofs p ON p.worker_receipt_id=r.receipt_id
        JOIN sol_rewards.cash_transactions c ON c.worker_address=r.recipient AND c.signature=r.signature AND c.finalized_slot=r.finalized_slot
        LEFT JOIN sol_rewards.funding_certificates f USING(receipt_id) WHERE r.receipt_id=$1`,[receiptId]);
      requireValue(receipt,'CASH_RECEIPT_UNOBSERVED');
      requireValue(receipt.assessment_hash,'CASH_FUNDING_UNQUALIFIED');
      const { rows: [bound] } = await pool.query('SELECT * FROM sol_rewards.cash_receipt_bindings WHERE receipt_id=$1',[receiptId]);
      if (bound) { requireValue(bound.proof_hash === receipt.evidence_hash && bound.funding_assessment_hash === receipt.assessment_hash,'CASH_RECEIPT_CONFLICT'); return { status: 'duplicate' }; }
      const worker=await cashRow(pool,receipt.recipient), source=await cashSource(pool,receipt.source_mint);
      requireValue(worker.controls_hash === await cashControlsHash(source.manifest),'CASH_WORKER_POLICY_CONFLICT');
      const cash=await verifyObservedCash(pool,connection,{ workerAddress: receipt.recipient,signature: receipt.signature,slot: receipt.finalized_slot });
      requireValue(cash.evidenceHash === receipt.cash_hash,'CASH_TRANSACTION_CONFLICT');
      const verified=await verifyRewardTransaction({ connection,intent: source.intent,policy: source.manifest,programPins: source.program_pins,
        launchSignature: source.launch_signature,launchSlot: source.launch_slot,signature: receipt.signature,expectedSlot: receipt.finalized_slot });
      const index=verified.distributions.findIndex(p => p.evidence.instructionPath === receipt.instruction_path), proof=verified.distributions[index];
      requireValue(proof && proof.evidenceHash === receipt.evidence_hash && canonicalJson(proof.evidence) === canonicalJson(receipt.evidence) &&
        proof.evidence.messageHash === receipt.message_hash,'CASH_RECEIPT_CONFLICT');
      requireValue(verified.fundingAssessments[index].evidenceHash === receipt.assessment_hash,'CASH_FUNDING_CHANGED');
      return transaction(pool,async client => {
        await lockCash(client,receipt.recipient);
        const { rows: [old] }=await client.query('SELECT * FROM sol_rewards.cash_receipt_bindings WHERE receipt_id=$1',[receiptId]);
        if (old) { requireValue(old.proof_hash === proof.evidenceHash && old.funding_assessment_hash === receipt.assessment_hash,'CASH_RECEIPT_CONFLICT'); return { status: 'duplicate' }; }
        await client.query(`INSERT INTO sol_rewards.cash_receipt_bindings(receipt_id,worker_address,signature,amount_lamports,proof_hash,funding_assessment_hash)
          VALUES($1,$2,$3,$4,$5,$6)`,[receiptId,receipt.recipient,receipt.signature,receipt.amount_lamports,receipt.evidence_hash,receipt.assessment_hash]);
        await cashAudit(client,{ ...worker,source_mint: receipt.source_mint,policy_hash: receipt.policy_hash },'cash.receipt_bound',
          { receiptId,signature: receipt.signature,amountLamports: receipt.amount_lamports,evidenceHash: receipt.evidence_hash },correlationId);
        return { status: 'bound',executable: false };
      });
    },
    async recordOperatingSeed({ workerAddress,signature,requestId,correlationId = crypto.randomUUID() }) {
      address(workerAddress); checkSignature(signature); uuid(requestId); uuid(correlationId);
      const worker=await cashRow(pool,workerAddress); requireValue(worker,'CASH_WORKER_REQUIRED');
      const { rows: [cash] }=await pool.query('SELECT * FROM sol_rewards.cash_transactions WHERE worker_address=$1 AND signature=$2',[workerAddress,signature]);
      requireValue(cash,'CASH_RECEIPT_UNOBSERVED');
      const proof=await verifyOperatingSeed(connection,{ workerAddress,signature,slot: cash.finalized_slot });
      requireValue(proof.cashEvidenceHash === cash.evidence_hash,'CASH_TRANSACTION_CONFLICT');
      const hash=await sha256(canonicalJson(proof.evidence));
      return transaction(pool,async client => {
        await lockCash(client,workerAddress);
        const { rows: existing }=await client.query('SELECT * FROM sol_rewards.cash_operating_seeds WHERE request_id=$1 OR (worker_address=$2 AND signature=$3)',[requestId,workerAddress,signature]);
        if (existing.length) {
          requireValue(existing.length === 1 && existing[0].worker_address === workerAddress && existing[0].signature === signature &&
            existing[0].request_id === requestId && existing[0].evidence_hash === hash,'CASH_SEED_CONFLICT');
          return { status: 'duplicate' };
        }
        await client.query(`INSERT INTO sol_rewards.cash_operating_seeds(worker_address,signature,request_id,amount_lamports,evidence_hash,evidence)
          VALUES($1,$2,$3,$4,$5,$6)`,[workerAddress,signature,requestId,proof.evidence.creditLamports,hash,proof.evidence]);
        await cashAudit(client,worker,'cash.seed_bound',{ requestId,signature,amountLamports: proof.evidence.creditLamports,evidenceHash: hash },correlationId);
        return { status: 'bound',executable: false };
      });
    },
  };
}
