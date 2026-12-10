import test from 'node:test';
import assert from 'node:assert/strict';
import { createPublicKey, verify, randomBytes } from 'node:crypto';
import { mkdtemp, chmod, lstat, readFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import bs58 from 'bs58';
import { mintPublicKey, createPrivateEnvelopeStore, createMintVaultReader, createMintVaultWriter } from '../src/mint-vault.js';
import { generateMintInventory } from '../src/mint-generator.js';
import { publicTestSeed, PUBLIC_BULL_TEST_MINT, testVault, memoryEnvelopeStore } from './custody-fixtures.js';
import { canonicalJson, sha256 } from '../../../base44/shared/solRewards/primitives.js';

test('sealed BULL inventory signs with the matching Ed25519 key; bytes and provider failures stay private', async () => {
  const f = await testVault(), message = Buffer.from('PUBLIC OFFLINE TEST MESSAGE');
  const publicKey = createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100','hex'),bs58.decode(PUBLIC_BULL_TEST_MINT)]),type: 'spki',format: 'der' });
  const first = await f.reader.signMessage(f.descriptor,message),second = await f.reader.signMessage(f.descriptor,message);
  assert.ok(first.equals(second)); assert.ok(verify(null,message,publicKey,first));
  const stored = (await f.store.get(f.descriptor.keyHandle)).toString();
  const seed = publicTestSeed();
  assert.ok(!stored.includes(seed.toString('base64')) && !stored.includes(seed.toString('hex')));
  seed.fill(0);
  assert.deepEqual(Object.keys(f.descriptor).sort(),['envelopeHash','keyHandle','sourceMint']);
  const bad = createMintVaultReader({ store: f.store,unwrapKey: async () => { throw new Error('SECRET_PROVIDER_SENTINEL'); } });
  await assert.rejects(bad.signMessage(f.descriptor,message), error => error.message === 'MINT_SIGNING_UNAVAILABLE' && !error.cause);
  f.provider.destroy();
});

test('hash, GCM authentication, AAD, handle and public key changes are rejected', async () => {
  const f = await testVault(), original = await f.store.get(f.descriptor.keyHandle);
  const variants = [value => { value.tag = randomBytes(16).toString('base64'); },value => { value.keyId = 'different-key'; },value => { value.keyHandle = crypto.randomUUID(); },value => { value.ciphertext = randomBytes(32).toString('base64'); },value => { value.sourceMint = PUBLIC_BULL_TEST_MINT.slice(0,-4) + 'BU11'; }];
  for (const mutate of variants) {
    const envelope = JSON.parse(original); mutate(envelope);
    const serialized = canonicalJson(envelope);
    f.store.envelopes.set(f.descriptor.keyHandle,Buffer.from(serialized));
    await assert.rejects(f.reader.signMessage({ ...f.descriptor,envelopeHash: await sha256(serialized) },Buffer.from('message')),/MINT_SIGNING_UNAVAILABLE/);
  }
  f.store.envelopes.set(f.descriptor.keyHandle,original);
  await assert.rejects(f.reader.signMessage({ ...f.descriptor,envelopeHash: 'f'.repeat(64) },Buffer.from('message')),/MINT_SIGNING_UNAVAILABLE/);
  f.provider.destroy();
});

test('private file store is exclusive, fsynced and rejects permissive files, symlinks and traversal', async t => {
  const root = await mkdtemp(join(tmpdir(),'bullpad-vault-'));
  t.after(() => rm(root,{ recursive: true,force: true }));
  const store = await createPrivateEnvelopeStore(join(root,'sealed'));
  const f = await testVault(store), file = join(root,'sealed',`${f.descriptor.keyHandle}.sealed`);
  assert.equal((await lstat(file)).mode & 0o777,0o600);
  assert.ok((await f.reader.signMessage(f.descriptor,Buffer.from('test'))).length === 64);
  await assert.rejects(store.putIfAbsent(f.descriptor.keyHandle,Buffer.from('replacement')),/EEXIST/);
  await assert.rejects(store.get('../outside'),/INVALID_ID/);
  const other = crypto.randomUUID(); await symlink(file,join(root,'sealed',`${other}.sealed`));
  await assert.rejects(store.get(other));
  await chmod(file,0o644); await assert.rejects(store.get(f.descriptor.keyHandle),/INSECURE_SEALED_MINT/);
  await chmod(join(root,'sealed'),0o755); await assert.rejects(createPrivateEnvelopeStore(join(root,'sealed')),/INSECURE_VAULT_DIRECTORY/);
  assert.ok((await readFile(file)).length > 32); f.provider.destroy();
});

test('no master-key fallback, invalid suffix or failed durable readback can enter inventory', async () => {
  assert.throws(() => createMintVaultWriter({ store: memoryEnvelopeStore(),keyId: 'none' }),/MINT_VAULT_REQUIRED/);
  const f = await testVault();
  const seed = randomBytes(32);
  if (!mintPublicKey(seed).endsWith('BULL')) await assert.rejects(f.writer.seal(seed),/INVALID_MINT_SUFFIX/);
  seed.fill(0);
  const bad = createMintVaultWriter({ store: { putIfAbsent: async () => {},get: async () => Buffer.from('not-durable') },wrapKey: f.provider.wrapKey,keyId: 'test' });
  const publicSeed = publicTestSeed();
  try { await assert.rejects(bad.seal(publicSeed),/MINT_SEAL_FAILED/); } finally { publicSeed.fill(0); f.provider.destroy(); }
});

test('dedicated generator respects attempt/cancellation limits and exposes only bounded progress', async () => {
  const abort = new AbortController(), reports = [],registered = [],f = await testVault();
  const options = { vaultWriter: f.writer,register: async entry => registered.push(entry),maximumAttempts: 4,maximumMints: 4,report: value => reports.push(value) };
  const result = await generateMintInventory(options);
  assert.equal(result.attempts,4); assert.equal(result.generated,registered.length); assert.equal(result.cancelled,false);
  assert.ok(registered.every(entry => entry.sourceMint.endsWith('BULL')));
  abort.abort(); assert.equal((await generateMintInventory({ ...options,signal: abort.signal })).attempts,0);
  await assert.rejects(generateMintInventory({ ...options,maximumAttempts: Infinity }),/INVALID_GENERATION_LIMIT/);
  assert.equal(reports.length,0);
  f.provider.destroy();
});
