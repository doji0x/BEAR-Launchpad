import { readFile } from 'node:fs/promises';
import pg from 'pg';
import { Connection } from '@solana/web3.js';
import { requireValue } from '../../../base44/shared/solRewards/primitives.js';
import { loadLaunchRuntimeConfig,assertLaunchRuntimeRole,createLaunchRuntime } from '../src/launch-runtime.js';
import { createEnvironmentMintVault } from '../src/mint-env-vault.js';
import { createRestrictedMintSigner } from '../src/mint-signer.js';
import { createMintSignerServer } from '../src/mint-signer-http.js';
import { createInventoryRegistrar } from '../src/mint-inventory.js';
import { generateMintInventory } from '../src/mint-generator.js';

const pools = {},log = value => process.stdout.write(`${JSON.stringify(value)}\n`);
let http,vault,stopping;
const abort = new AbortController();
async function stop() {
  if (!stopping) stopping = (async () => { abort.abort(); await http?.close(); await Promise.all(Object.values(pools).map(pool => pool.end())); vault?.destroy(); })();
  return stopping;
}
try {
  requireValue(process.argv.length === 3 || process.argv.length === 5,'LAUNCH_CONFIG_REQUIRED');
  const config = await loadLaunchRuntimeConfig(JSON.parse(await readFile(process.argv[2],'utf8')));
  for (const [role,options] of Object.entries(config.databases)) {
    pools[role] = new pg.Pool(options); pools[role].on('error',() => log({ event: 'launch.database_unavailable',role }));
    await assertLaunchRuntimeRole(pools[role],role);
  }
  const connection = new Connection(config.rpcUrl,{ commitment: 'finalized',disableRetryOnRateLimit: true });
  if (config.encodedKey) vault = await createEnvironmentMintVault({ directory: config.vaultDirectory,encodedKey: config.encodedKey,keyId: config.vaultKeyId });
  if (config.mode === 'inventory') {
    requireValue(process.argv.length === 5 && /^[1-9][0-9]*$/.test(process.argv[3]) && /^[1-9][0-9]*$/.test(process.argv[4]),'INVALID_WORKER_ARGUMENTS');
    for (const signal of ['SIGINT','SIGTERM']) process.once(signal,() => abort.abort());
    log(await generateMintInventory({ vaultWriter: vault.writer,register: createInventoryRegistrar({ pool: pools.inventory }),maximumAttempts: Number(process.argv[3]),maximumMints: Number(process.argv[4]),signal: abort.signal,report: log }));
    await stop();
  } else {
    requireValue(process.argv.length === 3,'LAUNCH_CONFIG_REQUIRED');
    http = config.mode === 'gateway' ? createLaunchRuntime({ config,pools,connection,log }).http : createMintSignerServer({
      token: config.apiToken,allowSigning: config.allowSigning,log,signer: createRestrictedMintSigner({ pool: pools.mint_signer,connection,
        vaultReader: vault?.reader ?? { signMessage() { requireValue(false,'MINT_SIGNING_DISABLED'); } } }) });
    await http.listen({ port: config.port }); log({ event: 'launch.listening',mode: config.mode,creationEnabled: config.allowCreation ?? false,signingEnabled: config.allowSigning,broadcastEnabled: config.allowBroadcast ?? false });
    for (const signal of ['SIGINT','SIGTERM']) process.once(signal,() => { stop().catch(() => { process.exitCode = 1; }); });
  }
} catch {
  log({ event: 'launch.start_failed',code: 'LAUNCH_RUNTIME_UNAVAILABLE' }); process.exitCode = 1; await stop();
}
