import { readFile } from 'node:fs/promises';
import pg from 'pg';
import { Connection } from '@solana/web3.js';
import { requireValue } from '../../../base44/shared/solRewards/primitives.js';
import { verificationFailure } from '../../../base44/shared/solRewards/verificationFailure.js';
import { loadRuntimeConfig, assertRuntimeRole } from '../src/runtime-config.js';
import { createEnvironmentWorkerSigner } from '../src/worker-env-custody.js';
import { createWorkerSignerServer } from '../src/worker-signer-http.js';
import { createWorkerRuntime } from '../src/worker-runtime.js';

// This entry point applies no migrations and sends no transaction at startup.
// Node --env-file may load a process-specific server file before this script.
const pools = {}, log = value => process.stdout.write(`${JSON.stringify(value)}\n`);
let http, scheduler, stopping;
async function stop() {
  if (!stopping) stopping = (async () => {
    await Promise.all([scheduler?.stop(), http?.close()]);
    await Promise.all(Object.values(pools).map(pool => pool.end()));
  })();
  return stopping;
}
try {
  requireValue(process.argv.length === 3, 'RUNTIME_CONFIG_REQUIRED');
  const config = loadRuntimeConfig(JSON.parse(await readFile(process.argv[2], 'utf8')));
  for (const [role, options] of Object.entries(config.databases)) {
    const pool = pools[role] = new pg.Pool(options);
    pool.on('error', () => log({ event: 'runtime.database_unavailable', role }));
    await assertRuntimeRole(pool, role);
  }
  const connection = new Connection(config.rpcUrl, { commitment: 'finalized', disableRetryOnRateLimit: true });
  if (config.mode === 'signer') {
    http = createWorkerSignerServer({ pool: pools.worker_signer, workerAddress: config.workerAddress, token: config.apiToken, log,
      signer: createEnvironmentWorkerSigner({ pool: pools.worker_signer, connection, workerAddress: config.workerAddress, allowSigning: config.allowSigning }) });
  } else ({ http, scheduler } = createWorkerRuntime({ config, pools, connection, log }));
  await http.listen({ port: config.port });
  log({ event: 'runtime.listening', mode: config.mode, workerAddress: config.workerAddress,
    signingEnabled: config.allowSigning ?? false, executionEnabled: config.schedule?.executionEnabled ?? false });
  scheduler?.start();
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { stop().catch(() => { process.exitCode = 1; }); });
} catch (error) {
  log({ event: 'runtime.start_failed', ...verificationFailure(error) });
  process.exitCode = 1; await stop();
}
