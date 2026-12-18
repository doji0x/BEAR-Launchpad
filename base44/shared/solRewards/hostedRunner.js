import { nextHostedAction, protectedRewards, settleHosted } from './hostedCore.js';
import { requireValue } from './primitives.js';
const safeCode = (error, fallback) => typeof error?.code === 'string' && /^[A-Z_]{3,80}$/.test(error.code) ? error.code : fallback;

export async function runHostedRewards({ store, chain, now = () => Date.now(), wait = ms => new Promise(resolve => setTimeout(resolve, ms)), timeLimit = 180000,
  log = event => console.info(JSON.stringify(event)) }) {
  const runId = crypto.randomUUID();
  const record = (event, fields = {}) => log({ event, runId, at: new Date(now()).toISOString(), ...fields });
  if (!await store.acquire()) return { skipped: true, reason: 'A reward run is already in progress.' };
  const deadline = now() + timeLimit, visited = new Set();
  let completed = 0, submitted = 0, outcome = 'No eligible rewards to process.', lastError = '';
  try {
    while (now() < deadline && submitted < 12) {
      let state = await store.owned(), data = state.solRewards;
      requireValue(data?.version === 1, 'HOSTED_REWARDS_NOT_CONFIGURED');
      chain.assertWallet(data.config.policy.workerAddress);
      if (data.pending) {
        const settled = await chain.reconcile(data.pending, data.config);
        if (!settled) {
          if (!state.solRewardsEnabled) return { pending: true, reason: 'Paused; the saved transaction is still being checked.' };
          // Re-read the lease and pause flag immediately before each broadcast.
          state = await store.owned();
          if (state.solRewardsEnabled && state.solRewards.pending?.id === data.pending.id) await chain.broadcast(data.pending);
          if (now() + 2500 >= deadline) break;
          await wait(2000); continue;
        }
        await store.receipt(settled);
        const next = settleHosted(data, settled, new Date(now()).toISOString());
        await store.commit(state, next);
        record('rewards.settled', { attemptId: settled.id, signature: settled.signature, sourceMint: settled.sourceMint, purpose: settled.purpose,
          outcome: settled.outcome, received: settled.received, qualified: settled.qualified, spent: settled.spent, burned: settled.burned, fee: settled.fee, rent: settled.rent });
        visited.add(`${settled.sourceMint}:${settled.purpose}`);
        completed++; outcome = settled.outcome === 'succeeded' ? 'Verified reward receipts saved.' : 'Transaction settled; retry scheduled.';
        continue;
      }
      if (!state.solRewardsEnabled) return { skipped: true, reason: 'Reward automation is paused.', completed };
      const action = nextHostedAction(data, now(), visited);
      if (!action) break;
      visited.add(action.actionKey);
      const attemptId = crypto.randomUUID();
      // Persist the approved intent before the chain adapter can access signing.
      // No unsigned preparation can be broadcast; only pending contains signed bytes.
      state = await store.commit(state, { ...data, lastPreparation: { ...action, id: attemptId, at: new Date(now()).toISOString() } }, {}, true);
      data = state.solRewards;
      if (!state.solRewardsEnabled) return { skipped: true, reason: 'Reward automation is paused.', completed };
      try {
        const prepared = await chain.prepare(action, data.config, protectedRewards(data));
        if (prepared.skipped) {
          const next = structuredClone(data), source = next.sources[action.index];
          if (action.purpose === 'collection') source.lastClaimAt = new Date(now()).toISOString();
          source.lastError = ''; next.cursor = (action.index + 1) % next.sources.length;
          await store.commit(state, next); continue;
        }
        const next = structuredClone(data);
        next.pending = { ...prepared, id: attemptId, ...action };
        next.cursor = (action.index + 1) % next.sources.length;
        // A lost response can leave this committed. No broadcast happens until a
        // later read confirms this exact signature is the authoritative pending one.
        state = await store.commit(state, next, {}, true);
        record('rewards.saved', { attemptId: next.pending.id, signature: prepared.signature, sourceMint: action.sourceMint, purpose: action.purpose, principal: action.principal });
        if (state.solRewardsEnabled && state.solRewards.pending?.signature === prepared.signature) await chain.broadcast(next.pending);
        submitted++; outcome = 'Saved transaction awaiting finality.';
      } catch (error) {
        if (['WORKER_LEASE_LOST', 'WORKER_STATE_CHANGED'].includes(error.code)) throw error;
        state = await store.owned();
        if (state.solRewards.pending) throw error;
        const next = structuredClone(state.solRewards), source = next.sources.find(row => row.mint === action.sourceMint);
        source.lastError = safeCode(error, 'REWARD_PREPARATION_FAILED');
        next.cursor = (action.index + 1) % next.sources.length;
        await store.commit(state, next);
        lastError = source.lastError;
        record('rewards.source_blocked', { sourceMint: action.sourceMint, purpose: action.purpose, code: lastError });
      }
    }
    return { completed, submitted, pending: Boolean((await store.owned()).solRewards.pending), reason: outcome };
  } catch (error) {
    lastError = safeCode(error, 'REWARD_RUN_FAILED');
    throw error;
  } finally {
    await store.release({ lastRunAt: new Date(now()).toISOString(), lastOutcome: outcome, lastError });
    record('rewards.run_finished', { completed, submitted, outcome, code: lastError });
  }
}
