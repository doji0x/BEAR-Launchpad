import { randomBytes } from 'node:crypto';
import { setImmediate } from 'node:timers/promises';
import { requireValue } from '../../../base44/shared/solRewards/primitives.js';
import { mintPublicKey } from './mint-vault.js';

// Run in a dedicated process. No seed import, deterministic RNG or configurable
// suffix is accepted by the production search path. No candidate escapes in logs.
export async function generateMintInventory({ vaultWriter, register, maximumAttempts, maximumMints, signal, report = () => {} }) {
  requireValue(typeof vaultWriter?.seal === 'function' && typeof register === 'function' && typeof report === 'function', 'MINT_INVENTORY_REQUIRED');
  requireValue(Number.isSafeInteger(maximumAttempts) && maximumAttempts > 0 && maximumAttempts <= 1_000_000_000 && Number.isSafeInteger(maximumMints) && maximumMints > 0 && maximumMints <= 100, 'INVALID_GENERATION_LIMIT');
  const started = performance.now();
  let attempts = 0, generated = 0;
  while (attempts < maximumAttempts && generated < maximumMints && !signal?.aborted) {
    const seed = randomBytes(32);
    try {
      attempts++;
      if (mintPublicKey(seed).endsWith('BULL')) {
        const descriptor = await vaultWriter.seal(seed);
        await register(descriptor);
        generated++;
      }
    } finally { seed.fill(0); }
    if (attempts % 1024 === 0) {
      if (attempts % 65536 === 0) report({ event: 'mint_search.progress', attempts, generated });
      await setImmediate();
    }
  }
  return { event: 'mint_search.stopped', attempts, generated, cancelled: !!signal?.aborted, elapsedMilliseconds: Math.round(performance.now() - started) };
}
