import { prepareHost } from '../src/host-setup.js';
try {
  if (process.argv.length !== 3) throw new Error('HOST_DIRECTORY_REQUIRED');
  console.info(JSON.stringify({ event: 'host.prepared',...await prepareHost(process.argv[2]) }));
} catch { console.error(JSON.stringify({ event: 'host.prepare_failed',code: 'HOST_SETUP_UNAVAILABLE' })); process.exitCode = 1; }
