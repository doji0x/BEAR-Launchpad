// Local capacity sample only. Every candidate is discarded; no vault or RPC.
import { randomBytes } from 'node:crypto';
import { setImmediate } from 'node:timers/promises';
import { mintPublicKey } from '../src/mint-vault.js';
const count = Number(process.argv[2] ?? 20000);
if (!Number.isSafeInteger(count) || count < 1000 || count > 250000) throw new Error('INVALID_BENCHMARK_LIMIT');
const start = performance.now();
for (let i=0;i<count;i++) {
  const seed = randomBytes(32);
  try { mintPublicKey(seed).endsWith('BULL'); } finally { seed.fill(0); }
  if (i % 1024 === 0) await setImmediate();
}
const elapsedSeconds = (performance.now()-start)/1000,keysPerSecond = count/elapsedSeconds;
console.info(JSON.stringify({ node: process.version,attempts: count,elapsedSeconds: Number(elapsedSeconds.toFixed(3)),
  keysPerSecond: Math.round(keysPerSecond),theoreticalMeanSecondsPerBull: Math.round(58**4/keysPerSecond),persistedKeys: 0 }));
