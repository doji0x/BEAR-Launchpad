import { createCashIndexer } from './cash-indexer.js';
import { createRewardIndexer } from './reward-indexer.js';
import { createCashCredits } from './cash-rewards.js';
import { createCashReservations } from './cash-reservations.js';
import { createFeeHistory } from './fee-history.js';
import { createHistoricalCash } from './historical-cash.js';
import { createWorkerBuilder } from './worker-builder.js';
import { createWorkerDelivery } from './worker-delivery.js';
import { createWorkerRuntimeStore } from './worker-runtime-store.js';
import { createWorkerScheduler } from './worker-scheduler.js';
import { createCollectionPreview } from './collection-preview.js';
import { createWorkerSignerClient } from './worker-signer-http.js';
import { createWorkerRuntimeServer } from './worker-runtime-http.js';

export function createWorkerRuntime({ config, pools, connection, log }) {
  const workerAddress = config.workerAddress;
  const cash = createCashIndexer({ pool: pools.cash_reconciler, connection });
  const credits = createCashCredits({ pool: pools.cash_reconciler, connection });
  const scheduler = createWorkerScheduler({ workerAddress, settings: config.schedule, log,
    store: createWorkerRuntimeStore({ pool: pools.scheduler, workerAddress }), cash, credits,
    receipts: createRewardIndexer({ pool: pools.receipt_indexer, connection }),
    history: createFeeHistory({ pool: pools.fee_historian, connection }),
    historicalCash: createHistoricalCash({ pool: pools.cash_reconciler, connection }),
    reservations: createCashReservations({ pool: pools.cash_reserver, connection }),
    builder: createWorkerBuilder({ pool: pools.worker_builder, connection, lookupAddresses: config.lookupAddresses,
      computeUnits: config.computeUnits, priorityMicroLamports: config.priorityMicroLamports }),
    signer: createWorkerSignerClient({ url: config.signerUrl, token: config.signerToken }),
    delivery: createWorkerDelivery({ pool: pools.worker_delivery, connection, allowBroadcast: config.schedule.executionEnabled }),
    previewCollection: createCollectionPreview({ connection }),
  });
  const http = createWorkerRuntimeServer({ pool: pools.scheduler, workerAddress, scheduler, cash, credits, token: config.apiToken, log });
  return { scheduler, http };
}
