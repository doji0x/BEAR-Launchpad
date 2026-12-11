import { address, exactKeys, requireValue, signature, uuid } from '../../../base44/shared/solRewards/primitives.js';
import { createPrivateServer } from './private-http.js';

export function createWorkerRuntimeServer({ pool, workerAddress, scheduler, cash, credits, token, log }) {
  address(workerAddress);
  return createPrivateServer({ token, log, routes: {
    'GET /v1/status': { action: 'status', handle: () => scheduler.status() },
    'POST /v1/wake': { action: 'wake', handle: body => { exactKeys(body, []); return scheduler.wake(); } },
    'POST /v1/bootstrap': { action: 'bootstrap', handle: async (body, correlationId) => {
      exactKeys(body, ['sourceMint']); address(body.sourceMint);
      const { rows: [row] } = await pool.query('SELECT manifest FROM sol_rewards.reward_sources WHERE source_mint=$1', [body.sourceMint]);
      requireValue(row?.manifest.workerAddress === workerAddress, 'PRIVATE_ATTEMPT_UNAVAILABLE');
      return cash.open({ sourceMint: body.sourceMint, correlationId });
    } },
    'POST /v1/seed': { action: 'seed', handle: async (body, correlationId) => {
      exactKeys(body, ['signature', 'requestId']); signature(body.signature); uuid(body.requestId);
      // Cash history must already contain this finalized, isolated transfer.
      // The body cannot specify the worker or invent an amount.
      return credits.recordOperatingSeed({ workerAddress, signature: body.signature, requestId: body.requestId, correlationId });
    } },
  } });
}
