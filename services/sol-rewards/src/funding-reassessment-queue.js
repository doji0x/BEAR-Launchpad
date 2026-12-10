import { appendAudit } from './journal.js';

// Same transaction as the held assessment. ON CONFLICT never resets a lease or
// reopens completed work on indexer replay. Explicit retry requests do that.
export async function queueFundingReassessment(client, { receiptId, sourceMint, policyHash, correlationId }) {
  const result = await client.query(`INSERT INTO sol_rewards.funding_reassessment_jobs(receipt_id)
    VALUES($1) ON CONFLICT DO NOTHING RETURNING receipt_id`, [receiptId]);
  if (result.rowCount) await appendAudit(client, `mainnet-beta:${sourceMint}`, 'funding.reassessment_queued',
    { sourceMint, policyHash, receiptId }, { correlationId });
  return result.rowCount;
}
