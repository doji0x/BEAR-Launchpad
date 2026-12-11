import { prepareHost } from '../src/host-setup.js';
try {
  if (![3,4].includes(process.argv.length)) throw new Error('HOST_DIRECTORY_REQUIRED');
  console.info(JSON.stringify({ event: 'host.prepared',...await prepareHost(process.argv[2],{ domain: process.argv[3] }) }));
} catch { console.error(JSON.stringify({ event: 'host.prepare_failed',code: 'HOST_SETUP_UNAVAILABLE' })); process.exitCode = 1; }
