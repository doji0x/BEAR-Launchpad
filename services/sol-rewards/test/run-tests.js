// Own the native PostgreSQL process outside Node's test harness. The embedded
// package's exit hook can otherwise race the harness's final result delivery.
import { spawn } from 'node:child_process';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import EmbeddedPostgres from 'embedded-postgres';

const directory = await mkdtemp(join(tmpdir(), 'bullpad-rewards-test-'));
const socket = createServer();
await new Promise(resolve => socket.listen(0, '127.0.0.1', resolve));
const port = socket.address().port;
await new Promise(resolve => socket.close(resolve));
const password = crypto.randomUUID();
const startupLog = [];
const log = value => { startupLog.push(String(value).slice(0,2000)); if (startupLog.length > 20) startupLog.shift(); };
const database = new EmbeddedPostgres({ databaseDir: join(directory, 'data'), user: 'postgres', password, port,
  persistent: false, autoRehydrateSymlinks: true, createPostgresUser: false,
  postgresFlags: ['-h', '127.0.0.1', '-k', ''], onLog: log, onError: log });
try {
  await database.initialise(); await database.start();
  const testDirectory = fileURLToPath(new URL('.', import.meta.url));
  const available = (await readdir(testDirectory)).filter(file => file.endsWith('.test.js')).sort();
  const selected = process.argv.find(arg => arg.startsWith('--file='))?.slice(7);
  if (selected && !available.includes(selected)) throw new Error('UNKNOWN_TEST_FILE');
  const files = selected ? [selected] : process.argv.includes('--database') ? ['custody.test.js', 'launch-registry.test.js', 'ledger.test.js', 'reward-indexer.test.js', 'cash.test.js','worker-database.test.js','worker-runtime.test.js'] : available;
  const options = { host: '127.0.0.1', port, user: 'postgres', password, database: 'postgres', max: 8, connectionTimeoutMillis: 5000, application_name: 'bullpad-disposable-test' };
  const child = spawn(process.execPath, ['--test', '--test-concurrency=1', ...files.map(file => join(testDirectory, file))], {
    stdio: 'inherit', env: { ...process.env, BULLPAD_TEST_DATABASE_CONFIG: JSON.stringify(options) },
  });
  process.exitCode = await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', code => resolve(code ?? 1)); });
} catch (error) {
  console.error('Disposable test database failed to start or run:', error?.message || 'POSTGRES_STARTUP_FAILED');
  console.error(startupLog.join('\n').replaceAll(password, '[REDACTED]'));
  process.exitCode = 1;
} finally {
  await database.stop();
  await rm(directory, { recursive: true, force: true });
}
