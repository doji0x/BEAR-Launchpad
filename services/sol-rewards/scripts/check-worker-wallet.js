import { workerAddressFromEnvironment } from '../src/worker-env-key.js';

// No RPC, database, transaction signing, or secret output. Load a server-only
// env file with Node's --env-file flag; do not pass the secret as a CLI argument.
try {
  console.info(JSON.stringify({ workerAddress: workerAddressFromEnvironment(), signingEnabled: false, broadcastingEnabled: false }));
} catch (error) {
  console.error(JSON.stringify({ code: ['WORKER_WALLET_REQUIRED', 'WORKER_WALLET_INVALID'].includes(error?.code) ? error.code : 'WORKER_WALLET_INVALID' }));
  process.exitCode = 1;
}
