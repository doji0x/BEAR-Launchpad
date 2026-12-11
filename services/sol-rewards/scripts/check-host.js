import { inspectHostConfiguration } from '../src/host-check.js';
try {
  if (process.argv.length !== 4) throw new Error('HOST_ARGUMENTS_REQUIRED');
  const result = await inspectHostConfiguration(process.argv[2],{ domain: process.argv[3] });
  console.info(JSON.stringify(result));
  if (!result.configurationReady) process.exitCode = 1;
} catch { console.error(JSON.stringify({ event: 'host.check_failed',code: 'HOST_CHECK_UNAVAILABLE' })); process.exitCode = 1; }
