import { readFile } from 'node:fs/promises';
import pg from 'pg';
import { requireValue } from '../../../base44/shared/solRewards/primitives.js';
import { migrateHost } from '../src/host-migrations.js';
let pool;
try {
  requireValue(process.argv.length === 3 && process.env.NODE_TLS_REJECT_UNAUTHORIZED !== '0','HOST_CONFIG_REQUIRED');
  const url = new URL(process.env.SOL_REWARDS_MIGRATION_DATABASE_URL);
  requireValue(['postgres:','postgresql:'].includes(url.protocol) && !url.search && !url.hash && url.hostname && url.username && url.password,'HOST_CONFIG_REQUIRED');
  pool = new pg.Pool({ host: url.hostname,port: Number(url.port || 5432),user: decodeURIComponent(url.username),password: decodeURIComponent(url.password),
    database: url.pathname.slice(1),ssl: { rejectUnauthorized: true },max: 1,connectionTimeoutMillis: 10000 });
  pool.on('error',() => {});
  const result = await migrateHost(pool,JSON.parse(await readFile(process.argv[2],'utf8')));
  console.info(JSON.stringify({ event: 'host.migrated',...result }));
} catch { console.error(JSON.stringify({ event: 'host.migration_failed',code: 'HOST_MIGRATION_UNAVAILABLE' })); process.exitCode = 1; }
finally { await pool?.end(); }
