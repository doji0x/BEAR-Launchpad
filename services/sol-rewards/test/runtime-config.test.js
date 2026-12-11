import test from 'node:test';
import assert from 'node:assert/strict';
import { loadRuntimeConfig, databaseOptions, runtimeRoles } from '../src/runtime-config.js';
import { publicKey } from './fixtures.js';
const schedule = { executionEnabled: false, intervalSeconds: 300, tickSeconds: 5, sourcesPerTick: 10, historySteps: 10, pageSize: 100, bindingsPerSource: 10,
  minimumCollectionLamports: '1000000', minimumPurchaseLamports: '1000000', maximumPurchaseLamports: '1000000', feeCeilingLamports: '10000', rentCeilingLamports: '20000000' };
function fixture(mode = 'worker') {
  const roles = mode === 'worker' ? runtimeRoles : ['worker_signer'];
  const databaseEnv = Object.fromEntries(roles.map(role => [role, `SOL_REWARDS_${role.toUpperCase()}_DATABASE_URL`]));
  const env = { SOL_REWARDS_RPC_URL: 'https://rpc.example/private-api-key', SOL_REWARDS_API_TOKEN: 'a'.repeat(64), SOL_REWARDS_SIGNER_TOKEN: 'b'.repeat(64),
    ...Object.fromEntries(Object.values(databaseEnv).map(name => [name, 'postgresql://worker:secret@db.example/rewards'])) };
  const config = { mode, workerAddress: publicKey('runtime-worker'), port: 8788, rpcUrlEnv: 'SOL_REWARDS_RPC_URL', apiTokenEnv: 'SOL_REWARDS_API_TOKEN', databaseEnv,
    ...(mode === 'worker' ? { signerUrl: 'https://private.example', signerTokenEnv: 'SOL_REWARDS_SIGNER_TOKEN', lookupAddresses: [], computeUnits: 600000, priorityMicroLamports: '0', schedule: { ...schedule } } : { allowSigning: false }) };
  return { config, env };
}
test('runtime config uses separate role pools, verified remote TLS and explicit disabled modes', () => {
  const f = fixture(), config = loadRuntimeConfig(f.config, f.env);
  assert.equal(config.schedule.executionEnabled, false);
  for (const role of runtimeRoles) { assert.deepEqual(config.databases[role].ssl, { rejectUnauthorized: true }); assert.equal(config.databases[role].options, `-c role=sol_rewards_${role}`); }
  const s = fixture('signer'); assert.equal(loadRuntimeConfig(s.config, s.env).allowSigning, false);
});
test('coordinator rejects worker secrets and signer/operator token reuse', () => {
  const f = fixture(); f.env.WORKER_WALLET = 'never-output-this'; assert.throws(() => loadRuntimeConfig(f.config, f.env), /RUNTIME_KEY_ISOLATION_REQUIRED/);
  delete f.env.WORKER_WALLET; f.env.SOL_REWARDS_SIGNER_TOKEN = f.env.SOL_REWARDS_API_TOKEN; assert.throws(() => loadRuntimeConfig(f.config, f.env), /RUNTIME_CONFIG_INVALID/);
});
test('runtime rejects missing/unknown fields, implicit enabled modes, floating amounts and unfrozen ALT configuration', () => {
  for (const change of [f => { delete f.config.schedule.executionEnabled; }, f => { f.config.schedule.executionEnabled = 'false'; },
    f => { f.config.schedule.feeCeilingLamports = 5000; }, f => { f.config.schedule.executionEnabled = true; },
    f => { f.config.allowSigning = true; }, f => { f.env.NODE_TLS_REJECT_UNAUTHORIZED = '0'; }, f => { delete f.env.SOL_REWARDS_RPC_URL; }]) {
    const f = fixture(); change(f); assert.throws(() => loadRuntimeConfig(f.config, f.env));
  }
});
test('database secrets cannot override roles or disable remote TLS through URL parameters', () => {
  for (const url of ['postgresql://u:p@remote/db?sslmode=disable', 'postgresql://u:p@remote/db?options=-crole%3Dadmin', 'file:///secret', 'postgresql://u:p@remote/db#secret']) {
    assert.throws(() => databaseOptions(url, 'scheduler'), /RUNTIME_DATABASE_INVALID/);
  }
  assert.equal(databaseOptions('postgresql://u:p@127.0.0.1/db', 'scheduler').ssl, false);
});
