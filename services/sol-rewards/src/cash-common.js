import { validateLaunchIntent } from '../../../base44/shared/solRewards/launchIntent.js';
import { canonicalJson, requireValue, sha256 } from '../../../base44/shared/solRewards/primitives.js';
import { appendAudit } from './journal.js';

export async function cashSource(pool, sourceMint) {
  const { rows: [source] } = await pool.query('SELECT * FROM sol_rewards.reward_sources WHERE cluster=$1 AND source_mint=$2',['mainnet-beta',sourceMint]);
  requireValue(source,'REWARD_LOCK_UNVERIFIED'); await validateLaunchIntent(source.intent,source.manifest);
  requireValue(source.intent.sourceMint === sourceMint && source.intent.policyHash === source.policy_hash,'REWARD_SOURCE_MISMATCH');
  return source;
}
export const cashControlsHash = policy => sha256(canonicalJson(Object.fromEntries([
  'workerAddress','officialMint','treasuryAddress','operatingSeedLamports','operatingFloorLamports',
  'maximumCycleSpendLamports','maximumDailySpendLamports','maximumPriorityFeeLamports',
].map(field => [field,policy[field]]))));
export const cashRow = async (pool, workerAddress) => (await pool.query(`SELECT w.*,c.* FROM sol_rewards.cash_workers w
  JOIN sol_rewards.cash_cursors c USING(worker_address) WHERE worker_address=$1`,[workerAddress])).rows[0];
export async function lockCash(client, workerAddress, revision) {
  const { rows: [row] } = await client.query('SELECT * FROM sol_rewards.cash_cursors WHERE worker_address=$1 FOR UPDATE',[workerAddress]);
  requireValue(row && (revision === undefined || row.revision === revision),'STALE_CASH_CURSOR'); return row;
}
export const cashAudit = (client,worker,type,fields,correlationId) => appendAudit(client,`mainnet-beta:${worker.source_mint}`,type,
  { sourceMint: worker.source_mint,policyHash: worker.policy_hash,workerAddress: worker.worker_address,...fields },{ correlationId });
