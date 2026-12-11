import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { Keypair } from '@solana/web3.js';
import bs58 from 'bs58';
import { workerAddressFromEnvironment } from '../src/worker-env-key.js';
import { createEnvironmentWorkerCustody } from '../src/worker-env-custody.js';
import { verificationFailure } from '../../../base44/shared/solRewards/verificationFailure.js';
const run = promisify(execFile);
const blockedPool = { query: async () => assert.fail('Unexpected database access'), connect: async () => assert.fail('Unexpected database access') };

test('server key reader accepts canonical base58 and JSON Solana keys and exposes only their address', () => {
  const wallet = Keypair.generate(), bytes = Array.from(wallet.secretKey), expected = wallet.publicKey.toBase58();
  for (const value of [bs58.encode(wallet.secretKey), JSON.stringify(bytes), ` \n${JSON.stringify(bytes)} \n`]) {
    assert.equal(workerAddressFromEnvironment({ WORKER_WALLET: value }), expected);
  }
});

test('malformed, truncated, mismatched and coercible key material returns bounded errors', () => {
  const bytes = Array.from(Keypair.generate().secretKey), wrongPublic = [...bytes]; wrongPublic[63] ^= 1;
  const cases = ['SECRET malformed [', '[secret]', '{}', 'x'.repeat(2000), bs58.encode(Uint8Array.from(bytes.slice(0, 32))),
    JSON.stringify(bytes.slice(0, 63)), JSON.stringify(wrongPublic), bs58.encode(Uint8Array.from(wrongPublic)),
    ...[-1, 256, 1.5, '1', null, true].map(value => JSON.stringify([value, ...bytes.slice(1)]))];
  for (const value of cases) assert.throws(() => workerAddressFromEnvironment({ WORKER_WALLET: value }), error => {
    assert.equal(error.message, 'WORKER_WALLET_INVALID');
    assert.equal(error.cause, undefined);
    assert.equal(JSON.stringify(error).includes('SECRET'), false);
    assert.equal(verificationFailure(error).verificationReason, 'WORKER_WALLET_INVALID');
    return true;
  });
  for (const env of [{}, { WORKER_WALLET: '' }, { WORKER_WALLET: '  ' }, { WORKER_WALLET: 123 }]) {
    assert.throws(() => workerAddressFromEnvironment(env), /WORKER_WALLET_REQUIRED/);
  }
});

test('environment custody requires an explicit matching worker and never signs by default', async () => {
  const wallet = Keypair.generate(), workerAddress = wallet.publicKey.toBase58(), env = { WORKER_WALLET: bs58.encode(wallet.secretKey) };
  const custody = createEnvironmentWorkerCustody({ pool: blockedPool, workerAddress, env });
  const identity = { workerAddress, attemptId: crypto.randomUUID(), messageHash: 'a'.repeat(64) };
  await assert.rejects(custody.signMessage(identity, new Uint8Array([1])), /WORKER_SIGNING_DISABLED/);
  assert.equal(JSON.stringify(custody), JSON.stringify({ workerAddress }));
  assert.throws(() => createEnvironmentWorkerCustody({ pool: blockedPool, workerAddress: Keypair.generate().publicKey.toBase58(), env, allowSigning: true }), /WORKER_WALLET_MISMATCH/);
  assert.throws(() => createEnvironmentWorkerCustody({ pool: blockedPool, workerAddress, env: {}, allowSigning: true }), /WORKER_WALLET_REQUIRED/);
  assert.throws(() => createEnvironmentWorkerCustody({ pool: blockedPool, workerAddress, env, allowSigning: 'true' }), /WORKER_CUSTODY_REQUIRED/);
});

test('paused custody recovery does not load a private key or generate a signature', async () => {
  const workerAddress = Keypair.generate().publicKey.toBase58(); let reads = 0;
  const pool = { ...blockedPool, query: async () => { reads++; return { rows: [] }; } };
  const env = new Proxy({}, { get: () => assert.fail('Paused recovery read a secret') });
  const custody = createEnvironmentWorkerCustody({ pool, workerAddress, env });
  assert.equal(await custody.recoverSignature({ workerAddress, attemptId: crypto.randomUUID(), messageHash: 'a'.repeat(64) }), null);
  assert.equal(reads, 1);
});

test('the env-file preflight prints only the public identity and never enables execution', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'worker-env-check-')); t.after(() => rm(folder, { recursive: true, force: true }));
  const wallet = Keypair.generate(), secret = bs58.encode(wallet.secretKey), path = join(folder, 'worker.env');
  await writeFile(path, `WORKER_WALLET=${secret}\n`, { mode: 0o600 });
  const script = fileURLToPath(new URL('../scripts/check-worker-wallet.js', import.meta.url));
  const env = { ...process.env }; delete env.WORKER_WALLET;
  const { stdout, stderr } = await run(process.execPath, [`--env-file=${path}`, script], { env });
  assert.deepEqual(JSON.parse(stdout), { workerAddress: wallet.publicKey.toBase58(), signingEnabled: false, broadcastingEnabled: false });
  assert.equal(`${stdout}${stderr}`.includes(secret), false);
  await writeFile(path, 'WORKER_WALLET=SECRET_invalid_input\n');
  await assert.rejects(run(process.execPath, [`--env-file=${path}`, script], { env }), error => {
    assert.equal(error.code, 1); assert.equal(error.stdout, '');
    assert.equal(error.stderr.includes('SECRET_invalid_input'), false);
    assert.match(error.stderr, /"code":"WORKER_WALLET_INVALID"/); return true;
  });
});
