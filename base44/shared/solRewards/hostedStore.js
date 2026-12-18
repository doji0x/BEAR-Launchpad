import { canonicalJson, requireValue } from './primitives.js';
import { getBuybackState } from '../burnBuybackConfig.ts';

// A single named record is the financial commit boundary. Base44 rechecks an
// updateMany predicate atomically when it contains one exact record id.
export function createHostedStore(db, now = () => Date.now()) {
  let lease = null;
  const read = () => getBuybackState(db);
  async function acquire() {
    const state = await read(), token = crypto.randomUUID();
    const result = await db.BurnBuybackState.updateMany({ id: state.id, lockUntil: { $lte: new Date(now()).toISOString() } },
      { $set: { lockToken: token, lockUntil: new Date(now() + 600000).toISOString() } });
    if (result.updated !== 1) return false;
    lease = { id: state.id, token };
    return true;
  }
  async function owned() {
    const state = await read();
    requireValue(lease && state.id === lease.id && state.lockToken === lease.token && Date.parse(state.lockUntil) > now(), 'WORKER_LEASE_LOST');
    return state;
  }
  async function commit(state, data, patch = {}, requireEnabled = false) {
    requireValue(lease && state.lockToken === lease.token, 'WORKER_LEASE_LOST');
    const revision = state.solRewardsRevision ?? 0;
    const query = { id: lease.id, lockToken: lease.token, lockUntil: { $gt: new Date(now()).toISOString() },
      solRewardsRevision: state.solRewardsRevision === undefined ? { $exists: false } : revision,
      ...(requireEnabled ? { solRewardsEnabled: true } : {}) };
    requireValue(new TextEncoder().encode(JSON.stringify(data)).length <= 800000, 'REWARD_STATE_CAPACITY');
    const result = await db.BurnBuybackState.updateMany(query, { $set: { ...patch, solRewards: data, solRewardsRevision: revision + 1 } });
    requireValue(result.updated === 1, 'WORKER_STATE_CHANGED');
    return owned();
  }
  async function release(patch = {}) {
    if (!lease) return;
    await db.BurnBuybackState.updateMany({ id: lease.id, lockToken: lease.token },
      { $set: { ...patch, lockToken: '', lockUntil: '1970-01-01T00:00:00.000Z' } });
    lease = null;
  }
  async function receipt(value) {
    const rows = await db.SolRewardReceipt.filter({ attemptId: value.id }, 'created_date', 2);
    requireValue(rows.length <= 1, 'DUPLICATE_REWARD_RECEIPT');
    if (rows.length) requireValue(canonicalJson(rows[0].receipt) === canonicalJson(value), 'REWARD_RECEIPT_CHANGED');
    else await db.SolRewardReceipt.create({ attemptId: value.id, signature: value.signature, sourceMint: value.sourceMint,
      purpose: value.purpose, outcome: value.outcome, receipt: value });
  }
  return { read, acquire, owned, commit, release, receipt };
}
