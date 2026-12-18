import { emptySource } from '../../../base44/shared/solRewards/hostedCore.js';
import { completePolicy, mint } from './fixtures.js';
export const NOW = Date.parse('2026-12-17T12:00:00Z');
export function hostedData() {
  return { version: 1, config: { policy: { ...completePolicy(), officialMint: mint(1) }, lookupAddresses: [],
    minimumCollectionLamports: '1', minimumPurchaseLamports: '1' }, sources: [emptySource(mint(1), new Date(NOW).toISOString())],
    pending: null, cursor: 0, daily: {}, fees: '0', rent: '0', history: [] };
}
export function memoryEntities(data = hostedData()) {
  const state = { id: 'control', key: 'burn-v1', lockUntil: new Date(0).toISOString(), lockToken: '', solRewardsRevision: 0,
    solRewardsEnabled: true, automationEnabled: false, ...(data ? { solRewards: data } : {}) };
  const records = [], writes = [], failures = {};
  const matches = (row, query) => Object.entries(query).every(([key, value]) => {
    if (value && typeof value === 'object') return Object.entries(value).every(([op, expected]) =>
      op === '$lte' ? row[key] <= expected : op === '$gt' ? row[key] > expected : op === '$exists' ? (row[key] !== undefined) === expected : op === '$ne' ? row[key] !== expected : false);
    return row[key] === value;
  });
  const db = {
    BurnBuybackState: {
      filter: async query => matches(state, query) ? [structuredClone(state)] : [],
      updateMany: async (query, update) => {
        writes.push(structuredClone({ query, update }));
        if (!matches(state, query)) return { updated: 0 };
        if (failures.beforeCommit && update.$set.solRewards) { failures.beforeCommit = false; throw new Error('SAVE_UNAVAILABLE'); }
        Object.assign(state, structuredClone(update.$set));
        if (failures.afterPendingCommit && update.$set.solRewards?.pending) { failures.afterPendingCommit = false; throw new Error('SAVE_RESPONSE_LOST'); }
        if (failures.afterCommit && update.$set.solRewards) { failures.afterCommit = false; throw new Error('SAVE_RESPONSE_LOST'); }
        return { updated: 1 };
      },
    },
    SolRewardReceipt: {
      filter: async query => structuredClone(records.filter(row => matches(row, query))),
      create: async row => { records.push(structuredClone(row)); if (failures.afterReceipt) { failures.afterReceipt = false; throw new Error('RECEIPT_RESPONSE_LOST'); } return row; },
    },
    BuybackRecord: { filter: async () => [] }, BurnRewardCycle: { filter: async () => [] },
  };
  return { db, state, records, writes, failures };
}
export function resultFor(pending, changes = {}) {
  return { id: pending.id, signature: pending.signature, sourceMint: pending.sourceMint, targetMint: pending.targetMint,
    purpose: pending.purpose, day: pending.day, outcome: 'succeeded', received: '0', qualified: '0', spent: '0', burned: '0', fee: '5', rent: '2', ...changes };
}
