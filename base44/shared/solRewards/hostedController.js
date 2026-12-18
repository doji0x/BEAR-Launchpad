import { address, exactKeys, requireValue } from './primitives.js';
import { assertSameIdentity, emptySource, hostedConfiguration, MAX_SOURCES, publicHostedState } from './hostedCore.js';
import { createHostedStore } from './hostedStore.js';
import { runHostedRewards } from './hostedRunner.js';

export async function hostedRewardAction({ db, runtime, body, now = () => Date.now() }) {
  const store = createHostedStore(db, now), state = await store.read();
  if (body.action === 'status') { exactKeys(body, ['action']); return publicHostedState(state); }
  if (body.action === 'setEnabled' && body.enabled === false) {
    exactKeys(body, ['action', 'enabled']);
    await db.BurnBuybackState.updateMany({ id: state.id }, { $set: { solRewardsEnabled: false } });
    return publicHostedState(await store.read());
  }
  if (body.action === 'run') { exactKeys(body, ['action']); return runHostedRewards({ store, chain: runtime.chain, now }); }
  requireValue(['configure', 'register', 'setEnabled'].includes(body.action), 'INVALID_ACTION');
  requireValue(await store.acquire(), 'WORKER_BUSY');
  try {
    let current = await store.owned(), data = current.solRewards;
    if (body.action === 'configure') {
      exactKeys(body, ['action', 'settings']);
      requireValue(!current.solRewardsEnabled && !data?.pending, 'PAUSE_BEFORE_CONFIGURING');
      const config = await hostedConfiguration(body.settings, runtime.workerAddress);
      if (data) assertSameIdentity(data.config.policy, config.policy);
      config.programPins = await runtime.chain.capturePrograms();
      await runtime.chain.verifySource(config.policy.officialMint, config);
      await runtime.chain.lookupTables(config.lookupAddresses, 0);
      const pending = await db.BuybackRecord.filter({ status: 'pending' }, 'created_date', 1);
      const cycles = await db.BurnRewardCycle.filter({ status: { $ne: 'completed' } }, 'created_date', 1);
      requireValue(!pending.length && !cycles.length, 'LEGACY_RECONCILIATION_REQUIRED');
      const next = data ? { ...data, config } : { version: 1, config, sources: [emptySource(config.policy.officialMint, new Date(now()).toISOString())],
        pending: null, cursor: 0, daily: {}, fees: '0', rent: '0', history: [] };
      current = await store.commit(current, next, { automationEnabled: false, solRewardsEnabled: false });
    } else {
      requireValue(data?.version === 1, 'HOSTED_REWARDS_NOT_CONFIGURED');
      runtime.chain.assertWallet(data.config.policy.workerAddress);
      if (body.action === 'register') {
        exactKeys(body, ['action', 'sourceMint']); address(body.sourceMint);
        await runtime.chain.verifySource(body.sourceMint, data.config);
        if (!data.sources.some(row => row.mint === body.sourceMint)) {
          requireValue(data.sources.length < MAX_SOURCES, 'REWARD_SOURCE_CAPACITY');
          data = { ...data, sources: [...data.sources, emptySource(body.sourceMint, new Date(now()).toISOString())] };
          current = await store.commit(current, data);
        }
      } else {
        exactKeys(body, ['action', 'enabled']); requireValue(body.enabled === true, 'INVALID_FIELDS');
        requireValue(current.automationEnabled !== true, 'LEGACY_WORKER_ACTIVE');
        await runtime.chain.verifySource(data.config.policy.officialMint, data.config);
        current = await store.commit(current, data, { solRewardsEnabled: true });
      }
    }
    return publicHostedState(current);
  } finally { await store.release(); }
}
