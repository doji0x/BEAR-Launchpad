import { requireValue, RewardError } from '../../../base44/shared/solRewards/primitives.js';

// These calls are read-only. A timed-out result cannot later mutate the ledger.
// Bound RPC time even when a reservation holds the shared wallet's row lock.
export function boundedCashRpc(connection, milliseconds = 10000) {
  requireValue(Number.isSafeInteger(milliseconds) && milliseconds > 0 && milliseconds <= 10000,'INVALID_RPC_DEADLINE');
  return Object.fromEntries(['getGenesisHash','getSlot','getSignaturesForAddress','getTransaction','getAccountInfoAndContext','getMultipleAccountsInfoAndContext','getMultipleAccountsInfo','getLatestBlockhash','getBlock','getMinimumBalanceForRentExemption','getLatestBlockhashAndContext','getBlockHeight','isBlockhashValid','getFeeForMessage','simulateTransaction','getSignatureStatuses'].map(method => [method,async (...args) => {
    requireValue(typeof connection[method] === 'function','CASH_RPC_METHOD_REQUIRED');
    let timer;
    try {
      return await Promise.race([
        Promise.resolve().then(() => connection[method](...args)).catch(() => { throw new RewardError('RPC_READ_FAILED'); }),
        new Promise((_,reject) => { timer=setTimeout(() => reject(new RewardError('RPC_READ_FAILED')),milliseconds); }),
      ]);
    } finally { clearTimeout(timer); }
  }]));
}
