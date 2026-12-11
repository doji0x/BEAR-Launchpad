import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp,readFile,rm,stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { prepareHost } from '../src/host-setup.js';
import { migrateHost,hostRoles } from '../src/host-migrations.js';
import { loadLaunchRuntimeConfig,assertLaunchRuntimeRole } from '../src/launch-runtime.js';
import { createEnvironmentMintWrapping } from '../src/mint-env-vault.js';
import { programFixtures } from './launch-fixtures.js';
import { completePolicy,publicKey } from './fixtures.js';

test('mint wrapping binds ciphertext to AAD, key ID and secret and fails after destruction', async () => {
  const encodedKey = randomBytes(32).toString('base64'),p = createEnvironmentMintWrapping({ encodedKey,keyId: 'test-v1' });
  const input = { keyId: 'test-v1',context: Buffer.from('test-mint'),plaintextKey: randomBytes(32) },wrappedKey = await p.wrapKey(input);
  assert.equal(wrappedKey.length,60); assert.ok((await p.unwrapKey({ ...input,wrappedKey })).equals(input.plaintextKey));
  for (const patch of [{ keyId: 'wrong' },{ context: Buffer.from('different mint') },{ wrappedKey: Buffer.alloc(60) }]) await assert.rejects(p.unwrapKey({ ...input,wrappedKey,...patch }),/MINT_WRAPPING_UNAVAILABLE/);
  const other = createEnvironmentMintWrapping({ encodedKey: randomBytes(32).toString('base64'),keyId: 'test-v1' });
  await assert.rejects(other.unwrapKey({ ...input,wrappedKey }),/MINT_WRAPPING_UNAVAILABLE/); other.destroy();
  p.destroy(); await assert.rejects(p.unwrapKey({ ...input,wrappedKey }),/MINT_WRAPPING_UNAVAILABLE/);
  assert.throws(() => createEnvironmentMintWrapping({ encodedKey: 'PRIVATE_SENTINEL',keyId: 'test-v1' }),error => error.message === 'MINT_WRAPPING_KEY_REQUIRED');
});

test('host setup generates isolated secret files, disabled configs and refuses credential replacement', async t => {
  const temp = await mkdtemp(join(tmpdir(),'bullpad-host-')),directory = join(temp,'private'); t.after(() => rm(temp,{ recursive: true,force: true }));
  const result = await prepareHost(directory); assert.equal(result.creationEnabled,false); assert.equal(result.executionEnabled,false);
  await assert.rejects(prepareHost(directory),/EEXIST/);
  for (const name of ['gateway.env','mint-signer.env','worker-signer.env','roles.json','tls/server.key']) assert.equal((await stat(join(directory,name))).mode & 0o777,0o600);
  const env = async name => Object.fromEntries((await readFile(join(directory,name),'utf8')).trim().split('\n').map(line => { const i = line.indexOf('='); return [line.slice(0,i),line.slice(i+1)]; }));
  const gatewayEnv = await env('gateway.env'),mintEnv = await env('mint-signer.env'),workerEnv = await env('worker.env');
  assert.ok(!('WORKER_WALLET' in gatewayEnv) && !('WORKER_WALLET' in workerEnv));
  assert.ok(!('SOL_REWARDS_MINT_VAULT_KEY' in gatewayEnv) && !('SOL_REWARDS_MINT_VAULT_KEY' in workerEnv));
  const mint = JSON.parse(await readFile(join(directory,'config/mint-signer.json'),'utf8'));
  const paused = await loadLaunchRuntimeConfig(mint,mintEnv); assert.equal(paused.encodedKey,null);
  assert.equal((await loadLaunchRuntimeConfig({ ...mint,allowSigning: true },mintEnv)).encodedKey.length,44);
  const gateway = JSON.parse(await readFile(join(directory,'config/gateway.json'),'utf8'));
  await assert.rejects(loadLaunchRuntimeConfig(gateway,gatewayEnv),/BOOTSTRAP_TEMPLATE_REQUIRED/);
  const ready = { ...gateway,policyTemplate: { ...completePolicy(),officialMint: null },programPins: (await programFixtures()).pins,lookupAddresses: [publicKey('lookup')] };
  assert.equal((await loadLaunchRuntimeConfig(ready,gatewayEnv)).allowCreation,false);
  for (const leak of [{ WORKER_WALLET: 'PRIVATE_SENTINEL' },{ SOL_REWARDS_MINT_VAULT_KEY: 'PRIVATE_SENTINEL' },{ NODE_TLS_REJECT_UNAUTHORIZED: '0' }]) await assert.rejects(loadLaunchRuntimeConfig(ready,{ ...gatewayEnv,...leak }),/RUNTIME_KEY_ISOLATION_REQUIRED/);
});

test('host migrations apply all schema and grants atomically, replay with checksums and reject unsafe runtime logins', async t => {
  const config = JSON.parse(process.env.BULLPAD_TEST_DATABASE_CONFIG),admin = new pg.Pool(config),name = 'bullpad_host_runtime';
  await admin.query(`CREATE DATABASE ${name}`); const owner = new pg.Pool({ ...config,database: name });
  t.after(async () => { await owner.end(); await admin.query(`DROP DATABASE ${name}`); await admin.end(); });
  const credentials = Object.fromEntries(hostRoles.map(role => [role,randomBytes(32).toString('hex')]));
  const first = await migrateHost(owner,credentials); assert.ok(first.applied > 20);
  assert.equal((await migrateHost(owner,credentials)).applied,0);
  await assert.rejects(migrateHost(owner,{ ...credentials,reserver: randomBytes(32).toString('hex') }),/HOST_ROLE_CONFLICT/);
  for (const role of ['inventory','reserver','mint_signer','launch_sender','launch_verifier']) {
    const pool = new pg.Pool({ ...config,database: name,user: `burn_login_${role}`,password: credentials[role],options: `-c role=sol_rewards_${role}` });
    try { await assertLaunchRuntimeRole(pool,role); await assert.rejects(pool.query('SELECT rolpassword FROM pg_authid'),/permission denied/); }
    finally { await pool.end(); }
  }
  await assert.rejects(assertLaunchRuntimeRole(owner,'reserver'),/RUNTIME_DATABASE_ROLE_UNSAFE/);
  await owner.query("UPDATE public.bullpad_schema_migrations SET sha256='changed' WHERE name='012_launch_gateway.sql'");
  await assert.rejects(migrateHost(owner,credentials),/HOST_MIGRATION_CHANGED/);
});
