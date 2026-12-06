// Explicit operator-owned adapter exports async createInventoryDependencies(),
// returning { vaultWriter, register, close }. No production credentials inferred.
import { pathToFileURL } from 'node:url';
import { isAbsolute } from 'node:path';
import { generateMintInventory } from '../src/mint-generator.js';
import { requireValue } from '../../../base44/shared/solRewards/primitives.js';
const [adapterPath, attemptsText, mintsText] = process.argv.slice(2);
let dependencies;
try {
  requireValue(process.argv.length === 5 && isAbsolute(adapterPath) && /^[1-9][0-9]{0,9}$/.test(attemptsText) && /^[1-9][0-9]{0,2}$/.test(mintsText), 'INVALID_WORKER_ARGUMENTS');
  const adapter = await import(pathToFileURL(adapterPath).href);
  dependencies = await adapter.createInventoryDependencies();
  const abort = new AbortController();
  process.once('SIGINT', () => abort.abort()); process.once('SIGTERM', () => abort.abort());
  const result = await generateMintInventory({ ...dependencies, maximumAttempts: Number(attemptsText), maximumMints: Number(mintsText), signal: abort.signal,
    report: value => console.info(JSON.stringify(value)) });
  console.info(JSON.stringify(result));
} catch {
  console.error(JSON.stringify({ event: 'mint_search.failed', code: 'MINT_INVENTORY_WORKER_FAILED' }));
  process.exitCode = 1;
} finally {
  try { await dependencies?.close?.(); } catch { process.exitCode = 1; }
}
