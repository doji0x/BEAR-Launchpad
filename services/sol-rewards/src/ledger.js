import { allocationDelta, validatePolicy } from '../../../base44/shared/solRewards/policy.js';
import { address, atomic, exactKeys, hashValue, MAX_U64, requireValue, RewardError, signature, uuid } from '../../../base44/shared/solRewards/primitives.js';
import { appendAudit, enqueue } from './journal.js';
import { transaction } from './database.js';

function validateReceipt(receipt) {
  exactKeys(receipt, ['cluster', 'sourceMint', 'policyHash', 'signature', 'instructionPath', 'recipient', 'amountLamports', 'slot', 'commitment', 'evidenceHash']);
  requireValue(receipt.cluster === 'mainnet-beta' && receipt.commitment === 'finalized', 'UNFINALIZED_RECEIPT');
  address(receipt.sourceMint); address(receipt.recipient); signature(receipt.signature);
  hashValue(receipt.policyHash); hashValue(receipt.evidenceHash);
  atomic(receipt.amountLamports, { positive: true, max: MAX_U64 }); atomic(receipt.slot, { positive: true, max: MAX_U64 });
  requireValue(typeof receipt.instructionPath === 'string' && /^(0|[1-9][0-9]{0,4})(\/(0|[1-9][0-9]{0,4})){0,7}$/.test(receipt.instructionPath), 'INVALID_PATH');
}

export function createLedger({ pool, verifyReceipt }) {
  return {
    async registerPendingCoin({ sourceMint, policy, correlationId = crypto.randomUUID() }) {
      address(sourceMint); uuid(correlationId);
      requireValue(sourceMint.endsWith('BULL'), 'INVALID_MINT_SUFFIX');
      const validated = await validatePolicy(policy, { requireReady: true });
      return transaction(pool, async client => {
        await client.query('INSERT INTO sol_rewards.policies (policy_hash,manifest) VALUES ($1,$2) ON CONFLICT DO NOTHING', [validated.policyHash, validated.policy]);
        const inserted = await client.query('INSERT INTO sol_rewards.coins (cluster,source_mint,policy_hash) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING source_mint', [policy.cluster, sourceMint, validated.policyHash]);
        const { rows: [existing] } = await client.query('SELECT policy_hash FROM sol_rewards.coins WHERE cluster=$1 AND source_mint=$2', [policy.cluster, sourceMint]);
        requireValue(existing.policy_hash === validated.policyHash, 'COIN_POLICY_CONFLICT');
        if (inserted.rowCount) {
          await client.query('INSERT INTO sol_rewards.coin_state (cluster,source_mint) VALUES ($1,$2)', [policy.cluster, sourceMint]);
          await appendAudit(client, `${policy.cluster}:${sourceMint}`, 'policy.registered', { sourceMint, policyHash: validated.policyHash }, { correlationId });
        }
        return { sourceMint, policyHash: validated.policyHash, duplicate: !inserted.rowCount, activationEnabled: false };
      });
    },

    // Foundation adapter, never an HTTP body-to-ledger shortcut. P4 production
    // wiring uses createRewardIndexer and records its distribution proof in the
    // same transaction, through the internal primitive below.
    async ingestReceipt(candidate, { correlationId = crypto.randomUUID() } = {}) {
      uuid(correlationId);
      if (typeof verifyReceipt !== 'function') throw new RewardError('RECEIPT_VERIFIER_REQUIRED', 503);
      const receipt = structuredClone(await verifyReceipt(candidate));
      validateReceipt(receipt);
      return transaction(pool, client => recordVerifiedReceipt(client, receipt, { correlationId }));
    },
  };
}

// Internal transactional primitive. Call only after authenticated chain verification.
// Migration 004 also requires a matching distribution proof before COMMIT.
export async function recordVerifiedReceipt(client, receipt, { correlationId }) {
  validateReceipt(receipt); uuid(correlationId);
  const { rows: [coin] } = await client.query(`SELECT s.worker_received::text,s.lock_verified,c.policy_hash,p.manifest
    FROM sol_rewards.coin_state s JOIN sol_rewards.coins c USING (cluster,source_mint)
    JOIN sol_rewards.policies p USING (policy_hash)
    WHERE s.cluster=$1 AND s.source_mint=$2 FOR UPDATE OF s`, [receipt.cluster, receipt.sourceMint]);
  if (!coin || !coin.lock_verified) throw new RewardError('REWARD_LOCK_UNVERIFIED', 409);
  const policy = await validatePolicy(coin.manifest, { requireReady: true });
  requireValue(policy.policyHash === coin.policy_hash && receipt.policyHash === coin.policy_hash, 'POLICY_MISMATCH');
  requireValue(receipt.recipient === policy.policy.workerAddress, 'WRONG_REWARD_RECIPIENT');
  const aggregate = `${receipt.cluster}:${receipt.sourceMint}`;
  const receiptId = crypto.randomUUID();
  const inserted = await client.query(`INSERT INTO sol_rewards.receipts
    (receipt_id,cluster,source_mint,policy_hash,signature,instruction_path,recipient,amount_lamports,finalized_slot,evidence_hash)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT DO NOTHING RETURNING receipt_id`,
  [receiptId, receipt.cluster, receipt.sourceMint, receipt.policyHash, receipt.signature, receipt.instructionPath, receipt.recipient, receipt.amountLamports, receipt.slot, receipt.evidenceHash]);
  if (!inserted.rowCount) {
    const { rows: [previous] } = await client.query(`SELECT receipt_id,policy_hash,amount_lamports::text,finalized_slot::text,evidence_hash FROM sol_rewards.receipts
      WHERE cluster=$1 AND signature=$2 AND instruction_path=$3 AND source_mint=$4 AND recipient=$5`, [receipt.cluster, receipt.signature, receipt.instructionPath, receipt.sourceMint, receipt.recipient]);
    if (!previous || previous.amount_lamports !== receipt.amountLamports || previous.policy_hash !== receipt.policyHash || previous.finalized_slot !== receipt.slot || previous.evidence_hash !== receipt.evidenceHash) throw new RewardError('RECEIPT_CONFLICT', 409);
    await appendAudit(client, aggregate, 'receipt.duplicate', { sourceMint: receipt.sourceMint, policyHash: receipt.policyHash, receiptId: previous.receipt_id }, { correlationId });
    return { duplicate: true, receiptId: previous.receipt_id };
  }
  const delta = allocationDelta(coin.worker_received, receipt.amountLamports);
  const accepted = await appendAudit(client, aggregate, 'receipt.accepted', {
    sourceMint: receipt.sourceMint, policyHash: receipt.policyHash, receiptId,
    signature: receipt.signature, instructionPath: receipt.instructionPath,
    amountLamports: receipt.amountLamports, slot: receipt.slot, evidenceHash: receipt.evidenceHash,
  }, { correlationId });
  for (const purpose of ['official', 'child', 'operations']) {
    if (delta[purpose] === '0') continue;
    await client.query('INSERT INTO sol_rewards.ledger_entries (entry_id,receipt_id,purpose,amount_lamports) VALUES ($1,$2,$3,$4)', [crypto.randomUUID(), receiptId, purpose, delta[purpose]]);
    await appendAudit(client, aggregate, 'allocation.credited', { sourceMint: receipt.sourceMint, policyHash: receipt.policyHash, receiptId, amountLamports: delta[purpose], purpose, causationId: accepted.eventId }, { correlationId });
  }
  await client.query('UPDATE sol_rewards.coin_state SET worker_received=$3,rounding_dust=$4 WHERE cluster=$1 AND source_mint=$2', [receipt.cluster, receipt.sourceMint, delta.total, Number(delta.dust)]);
  await enqueue(client, accepted.eventId, 'receipt.recorded');
  return { duplicate: false, receiptId, allocation: delta };
}
