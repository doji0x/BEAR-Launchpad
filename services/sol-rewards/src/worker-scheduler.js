import { address, atomic, exactKeys, MAX_U64, requireValue } from '../../../base44/shared/solRewards/primitives.js';
import { verificationFailure } from '../../../base44/shared/solRewards/verificationFailure.js';

export function validateSchedule(input) {
  exactKeys(input, ['executionEnabled', 'intervalSeconds', 'tickSeconds', 'sourcesPerTick', 'historySteps', 'pageSize', 'bindingsPerSource',
    'minimumCollectionLamports', 'minimumPurchaseLamports', 'maximumPurchaseLamports', 'feeCeilingLamports', 'rentCeilingLamports']);
  requireValue(typeof input.executionEnabled === 'boolean', 'RUNTIME_LIMIT_INVALID');
  for (const [key, min, max] of [['intervalSeconds', 1, 86400], ['tickSeconds', 1, 300], ['sourcesPerTick', 1, 100], ['historySteps', 1, 100], ['pageSize', 1, 1000], ['bindingsPerSource', 1, 100]]) {
    requireValue(Number.isSafeInteger(input[key]) && input[key] >= min && input[key] <= max, 'RUNTIME_LIMIT_INVALID');
  }
  for (const key of ['minimumCollectionLamports', 'minimumPurchaseLamports', 'maximumPurchaseLamports', 'feeCeilingLamports', 'rentCeilingLamports']) {
    atomic(input[key], { max: MAX_U64, positive: key !== 'rentCeilingLamports' });
  }
  requireValue(BigInt(input.minimumPurchaseLamports) <= BigInt(input.maximumPurchaseLamports), 'RUNTIME_LIMIT_INVALID');
  return Object.freeze({ ...input });
}

// One bounded, durable traversal per tick. Each lower layer retains its own
// database role, financial checks, idempotence and signing/broadcast gates.
export function createWorkerScheduler({ workerAddress, store, cash, receipts, history, credits, historicalCash,
  reservations, builder, signer, delivery, previewCollection, settings, log = () => {} }) {
  address(workerAddress); settings = validateSchedule(settings);
  const owner = crypto.randomUUID();
  let running = null, stopped = false, timer;
  const emit = value => { try { log(value); } catch { /* persistent financial audit remains authoritative */ } };
  async function tick() {
    const lease = await store.acquire(owner);
    if (!lease) return { status: 'busy' };
    const report = { status: 'completed', sources: 0, failures: 0, cashReady: false, executionEnabled: settings.executionEnabled };
    const renew = () => store.renew(lease);
    async function steps(operation) {
      for (let i = 0; i < settings.historySteps; i++) {
        if (stopped) return false;
        await renew();
        const result = await operation();
        if (result.status === 'caught_up') return true;
        if (['waiting', 'stale'].includes(result.status)) return false;
      }
      return false;
    }
    async function advance(cycle, mayExecute) {
      await renew();
      if (['settled', 'cancelled'].includes(cycle.reservation_status)) { await store.finish(lease, cycle); return; }
      let signed = ['signed', 'pending', 'blocked'].includes(cycle.outcome);
      if (cycle.outcome === 'signing') {
        try { await signer.recoverSigned({ attemptId: cycle.cycle_id }); signed = true; }
        catch (error) {
          await renew(); await store.waiting(lease, cycle, error);
          if (!mayExecute) return;
          // Retrying signApproved is safe only for this same persisted message.
          // The signer rechecks its lifetime and never substitutes a blockhash.
        }
      }
      if (signed) {
        // dispatch already reconciles before sending. Calling reconcile first
        // would renew delivery's retry delay on every tick and starve retries.
        await renew();
        if (mayExecute) await delivery.dispatch({ attemptId: cycle.cycle_id });
        else await delivery.reconcile({ attemptId: cycle.cycle_id });
        return;
      }
      if (!mayExecute) return;
      await renew();
      await reservations.reserve({ reservationId: cycle.cycle_id, sourceMint: cycle.source_mint, purpose: cycle.purpose,
        principalLamports: cycle.principal_lamports, feeCeilingLamports: cycle.fee_ceiling_lamports, rentCeilingLamports: cycle.rent_ceiling_lamports });
      await renew(); await builder.prepare({ attemptId: cycle.cycle_id, reservationId: cycle.cycle_id });
      await renew(); await signer.signApproved({ attemptId: cycle.cycle_id });
      await renew(); await delivery.dispatch({ attemptId: cycle.cycle_id });
    }
    async function safeCycle(cycle, mayExecute) {
      try { await advance(cycle, mayExecute); }
      catch (error) {
        await renew(); report.failures++; await store.waiting(lease, cycle, error);
        emit({ event: 'runtime.cycle_waiting', attemptId: cycle.cycle_id, ...verificationFailure(error) });
      }
    }
    try {
      try { report.cashReady = await steps(() => cash.step({ workerAddress, pageSize: settings.pageSize })); }
      catch (error) { await renew(); report.failures++; emit({ event: 'runtime.cash_waiting', ...verificationFailure(error) }); }
      const sources = await store.sources(lease, settings.sourcesPerTick);
      for (const source of sources) {
        if (stopped) break;
        report.sources++;
        let sourceReady = false;
        try {
          const receiptReady = await steps(() => receipts.step({ sourceMint: source.source_mint, pageSize: settings.pageSize }));
          if (receiptReady) {
            await renew(); await history.open({ sourceMint: source.source_mint });
            sourceReady = await steps(() => history.step({ sourceMint: source.source_mint, pageSize: settings.pageSize }));
          }
          if (report.cashReady) {
            const candidates = await store.bindings(lease, source.source_mint, settings.bindingsPerSource);
            for (const candidate of candidates) {
              try {
                await renew();
                if (candidate.kind === 'atomic') await credits.bindReward({ receiptId: candidate.receipt_id });
                else await historicalCash.bind({ receiptId: candidate.receipt_id });
              } catch (error) { await renew(); report.failures++; emit({ event: 'runtime.binding_waiting', receiptId: candidate.receipt_id, ...verificationFailure(error) }); }
            }
          }
        } catch (error) { await renew(); report.failures++; emit({ event: 'runtime.source_waiting', sourceMint: source.source_mint, ...verificationFailure(error) }); }
        const mayExecute = settings.executionEnabled && report.cashReady && sourceReady && !stopped;
        const active = await store.active(source.source_mint);
        // Recovery runs even if history is held or new signing is disabled.
        for (const cycle of active) await safeCycle(cycle, mayExecute);
        if (!mayExecute) continue;
        const occupied = new Set((await store.active(source.source_mint)).map(cycle => cycle.purpose));
        for (const purpose of ['collection', 'official', 'child']) {
          if (occupied.has(purpose) || stopped) continue;
          try {
            await renew();
            let principal = 0n;
            if (purpose === 'collection') {
              const preview = await previewCollection(source);
              if (atomic(preview.estimatedGrossLamports, { max: MAX_U64 }) < BigInt(settings.minimumCollectionLamports)) continue;
            } else {
              const available = await store.eligible(source.source_mint, purpose);
              const policyCap = BigInt(source.manifest.maximumCycleSpendLamports) - BigInt(settings.feeCeilingLamports) - BigInt(settings.rentCeilingLamports);
              principal = [available, BigInt(settings.maximumPurchaseLamports), policyCap].reduce((a, b) => a < b ? a : b);
              if (principal < BigInt(settings.minimumPurchaseLamports)) continue;
            }
            await renew();
            const cycle = await store.plan(lease, source, { purpose, principalLamports: principal.toString(),
              feeCeilingLamports: settings.feeCeilingLamports, rentCeilingLamports: settings.rentCeilingLamports }, settings.intervalSeconds);
            if (cycle) await safeCycle(cycle, true);
          } catch (error) { await renew(); report.failures++; emit({ event: 'runtime.plan_waiting', sourceMint: source.source_mint, purpose, ...verificationFailure(error) }); }
        }
      }
      emit({ event: 'runtime.tick', ...report });
      return report;
    } finally { await store.release(lease); }
  }
  function run() {
    if (stopped) return Promise.resolve({ status: 'stopped' });
    if (!running) running = tick().finally(() => { running = null; });
    return running;
  }
  async function loop() {
    try { await run(); } catch (error) { emit({ event: 'runtime.tick_waiting', ...verificationFailure(error) }); }
    if (!stopped) timer = setTimeout(loop, settings.tickSeconds * 1000);
  }
  return {
    tick: run,
    start() { requireValue(!timer && !stopped, 'RUNTIME_ALREADY_STARTED'); timer = setTimeout(loop, 0); },
    wake() {
      if (stopped) return { status: 'stopped' };
      const busy = Boolean(running);
      run().catch(error => emit({ event: 'runtime.tick_waiting', ...verificationFailure(error) }));
      return { status: busy ? 'busy' : 'accepted' };
    },
    status: async () => ({ ...await store.status(), executionEnabled: settings.executionEnabled, running: Boolean(running), stopped }),
    async stop() { stopped = true; clearTimeout(timer); if (running) await running.catch(() => {}); },
  };
}
