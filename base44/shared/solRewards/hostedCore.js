import { address, atomic, canonicalJson, exactKeys, requireValue } from './primitives.js';
import { draftPolicy, entitlements, validatePolicy } from './policy.js';

export const HOSTED_VERSION = 1;
export const MAX_SOURCES = 500;
export const INTERVAL_MS = 300000;
export const emptySource = (mint, now) => ({ mint, enrolledAt: now, received: '0', qualified: '0', held: '0',
  officialSpent: '0', childSpent: '0', officialBurned: '0', childBurned: '0', lastClaimAt: null, lastError: '' });

export async function hostedConfiguration(input, workerAddress) {
  exactKeys(input, ['officialMint', 'operatingFloorLamports', 'maximumCycleSpendLamports', 'maximumDailySpendLamports',
    'maximumPriorityFeeLamports', 'maximumSlippageBps', 'maximumPriceImpactBps', 'minimumCollectionLamports', 'minimumPurchaseLamports', 'lookupAddresses']);
  address(workerAddress); address(input.officialMint);
  requireValue(input.officialMint.endsWith('BULL'), 'INVALID_MINT_SUFFIX');
  const { lookupAddresses, minimumCollectionLamports, minimumPurchaseLamports, ...settings } = input;
  requireValue(Array.isArray(lookupAddresses) && lookupAddresses.length <= 4 && new Set(lookupAddresses).size === lookupAddresses.length, 'INVALID_LOOKUP_TABLES');
  lookupAddresses.forEach(address);
  atomic(minimumCollectionLamports, { positive: true }); atomic(minimumPurchaseLamports, { positive: true });
  const policy = { ...draftPolicy(), ...settings, workerAddress, operatingSeedLamports: settings.operatingFloorLamports };
  await validatePolicy(policy, { requireReady: true });
  requireValue(BigInt(minimumPurchaseLamports) <= BigInt(policy.maximumCycleSpendLamports), 'INVALID_LIMIT');
  return { policy, lookupAddresses, minimumCollectionLamports, minimumPurchaseLamports };
}

export function sourceBudget(source) {
  const allocated = entitlements(source.qualified);
  const official = atomic(allocated.official) - atomic(source.officialSpent);
  const child = atomic(allocated.child) - atomic(source.childSpent);
  requireValue(official >= 0n && child >= 0n && atomic(source.received) === atomic(source.qualified) + atomic(source.held), 'REWARD_LEDGER_MISMATCH');
  return { official: official.toString(), child: child.toString(), operations: allocated.operations,
    protected: (atomic(source.received) - atomic(source.officialSpent) - atomic(source.childSpent) - atomic(allocated.operations)).toString() };
}

export function protectedRewards(data) {
  return data.sources.reduce((sum, source) => sum + atomic(sourceBudget(source).protected), 0n).toString();
}

export function settleHosted(data, receipt, now) {
  requireValue(data.pending?.id === receipt.id && data.pending.signature === receipt.signature, 'SAVED_TRANSACTION_CHANGED');
  requireValue(['sourceMint', 'targetMint', 'purpose', 'day'].every(field => data.pending[field] === receipt[field]) &&
    ['succeeded', 'failed', 'expired'].includes(receipt.outcome), 'SAVED_TRANSACTION_CHANGED');
  const result = structuredClone(data), source = result.sources.find(row => row.mint === receipt.sourceMint);
  requireValue(source && ['collection', 'official', 'child'].includes(receipt.purpose), 'REWARD_SOURCE_UNAVAILABLE');
  if (receipt.outcome === 'succeeded') {
    if (receipt.purpose === 'collection') {
      const received = atomic(receipt.received), qualified = atomic(receipt.qualified);
      requireValue(qualified <= received, 'REWARD_LEDGER_MISMATCH');
      source.received = (atomic(source.received) + received).toString();
      source.qualified = (atomic(source.qualified) + qualified).toString();
      source.held = (atomic(source.held) + received - qualified).toString();
      source.lastClaimAt = now;
    } else {
      const budget = sourceBudget(source)[receipt.purpose], spent = atomic(receipt.spent), burned = atomic(receipt.burned);
      requireValue(spent > 0n && spent <= atomic(budget) && spent <= atomic(data.pending.principal) && burned > 0n, 'REWARD_BUDGET_EXCEEDED');
      source[`${receipt.purpose}Spent`] = (atomic(source[`${receipt.purpose}Spent`]) + spent).toString();
      source[`${receipt.purpose}Burned`] = (atomic(source[`${receipt.purpose}Burned`]) + burned).toString();
      // A transaction spanning midnight consumes both days' caps. Delayed finality
      // must not let a newly prepared cycle overspend the current day's limit.
      result.daily[receipt.day] = (atomic(result.daily[receipt.day] || '0') + spent).toString();
      const settledDay = now.slice(0, 10);
      if (settledDay !== receipt.day) result.daily[settledDay] = (atomic(result.daily[settledDay] || '0') + spent).toString();
    }
    source.lastError = '';
  } else source.lastError = receipt.code || 'TRANSACTION_FAILED';
  result.fees = (atomic(result.fees) + atomic(receipt.fee)).toString();
  result.rent = (atomic(result.rent) + atomic(receipt.rent)).toString();
  result.pending = null;
  result.history = [{ ...receipt, at: now }, ...result.history].slice(0, 30);
  sourceBudget(source);
  return result;
}

export function nextHostedAction(data, now, visited = new Set()) {
  const day = new Date(now).toISOString().slice(0, 10), policy = data.config.policy;
  const daily = atomic(policy.maximumDailySpendLamports) - atomic(data.daily[day] || '0');
  for (let offset = 0; offset < data.sources.length; offset++) {
    const index = (data.cursor + offset) % data.sources.length, source = data.sources[index], budget = sourceBudget(source);
    // Finish both burn allocations before another claim for the same source.
    for (const purpose of ['official', 'child']) {
      const available = [atomic(budget[purpose]), atomic(policy.maximumCycleSpendLamports), daily].reduce((a, b) => a < b ? a : b);
      const actionKey = `${source.mint}:${purpose}`;
      if (available >= atomic(data.config.minimumPurchaseLamports) && !visited.has(actionKey))
        return { sourceMint: source.mint, purpose, principal: available.toString(), targetMint: purpose === 'official' ? policy.officialMint : source.mint, index, day, actionKey };
    }
    const actionKey = `${source.mint}:collection`;
    if ((!source.lastClaimAt || now - Date.parse(source.lastClaimAt) >= INTERVAL_MS) && !visited.has(actionKey))
      return { sourceMint: source.mint, purpose: 'collection', principal: '0', targetMint: null, index, day, actionKey };
  }
  return null;
}

export function publicHostedState(state) {
  const data = state.solRewards;
  if (!data) return { version: HOSTED_VERSION, configured: false, enabled: false, sources: [], history: [] };
  const pending = data.pending;
  return { version: HOSTED_VERSION, configured: true, enabled: state.solRewardsEnabled === true, config: data.config,
    sources: data.sources.map(source => ({ ...source, available: sourceBudget(source) })),
    pending: data.pending ? { id: pending.id, signature: pending.signature, purpose: pending.purpose, sourceMint: pending.sourceMint, targetMint: pending.targetMint } : null,
    history: data.history, fees: data.fees, rent: data.rent, lastRunAt: state.lastRunAt, lastOutcome: state.lastOutcome,
    lastError: state.lastError, locked: Date.parse(state.lockUntil) > Date.now(), intervalMinutes: 5 };
}

export function assertSameIdentity(before, after) {
  requireValue(canonicalJson([before.workerAddress, before.officialMint, before.treasuryAddress]) ===
    canonicalJson([after.workerAddress, after.officialMint, after.treasuryAddress]), 'REWARD_IDENTITY_IMMUTABLE');
}
