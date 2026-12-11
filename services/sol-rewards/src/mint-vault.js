import { createCipheriv, createDecipheriv, createPrivateKey, createPublicKey, randomBytes, sign } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, lstat, open, realpath } from 'node:fs/promises';
import { isAbsolute, join, normalize } from 'node:path';
import bs58 from 'bs58';
import { address, canonicalJson, exactKeys, hashValue, requireValue, RewardError, sha256, uuid } from '../../../base44/shared/solRewards/primitives.js';

const privatePrefix = Buffer.from('302e020100300506032b657004220420', 'hex');
const publicPrefix = Buffer.from('302a300506032b6570032100', 'hex');
const domain = 'bullpad-mint-inventory-v1';
const maximumEnvelopeBytes = 16384;
function privateKey(seed) {
  requireValue(Buffer.isBuffer(seed) && seed.length === 32, 'INVALID_MINT_SEED');
  const der = Buffer.concat([privatePrefix, seed]);
  try { return createPrivateKey({ key: der, format: 'der', type: 'pkcs8' }); }
  finally { der.fill(0); }
}
export function mintPublicKey(seed) {
  const encoded = createPublicKey(privateKey(seed)).export({ format: 'der', type: 'spki' });
  requireValue(encoded.length === 44 && encoded.subarray(0,12).equals(publicPrefix), 'INVALID_ED25519_PUBLIC_KEY');
  return bs58.encode(encoded.subarray(12));
}
export function validateMintDescriptor(value) {
  exactKeys(value, ['sourceMint', 'keyHandle', 'envelopeHash']);
  address(value.sourceMint); uuid(value.keyHandle); hashValue(value.envelopeHash);
  requireValue(value.sourceMint.endsWith('BULL'), 'INVALID_MINT_SUFFIX');
}
function decoded(value, length, maximum = length) {
  requireValue(typeof value === 'string' && value.length <= Math.ceil(maximum / 3) * 4, 'INVALID_SEALED_MINT');
  const bytes = Buffer.from(value, 'base64');
  requireValue(bytes.toString('base64') === value && bytes.length >= length && bytes.length <= maximum, 'INVALID_SEALED_MINT');
  return bytes;
}
function context(envelope) {
  return Buffer.from(canonicalJson({ domain, version: 1, sourceMint: envelope.sourceMint, keyHandle: envelope.keyHandle, keyId: envelope.keyId }));
}

// The explicitly selected provider must bind the supplied AAD. Managed KMS and
// server-held wrapping are separate deployments; there is no automatic fallback.
export function createMintVaultWriter({ store, wrapKey, keyId }) {
  requireValue(typeof store?.putIfAbsent === 'function' && typeof store?.get === 'function' && typeof wrapKey === 'function', 'MINT_VAULT_REQUIRED');
  requireValue(typeof keyId === 'string' && /^[A-Za-z0-9/_:.+=@-]{1,200}$/.test(keyId), 'INVALID_WRAPPING_KEY_ID');
  return {
    async seal(seed) {
      const sourceMint = mintPublicKey(seed);
      requireValue(sourceMint.endsWith('BULL'), 'INVALID_MINT_SUFFIX');
      const keyHandle = crypto.randomUUID(), dek = randomBytes(32), nonce = randomBytes(12);
      const identity = { domain, version: 1, sourceMint, keyHandle, keyId }, aad = context(identity);
      try {
        const cipher = createCipheriv('aes-256-gcm', dek, nonce, { authTagLength: 16 });
        cipher.setAAD(aad);
        const ciphertext = Buffer.concat([cipher.update(seed), cipher.final()]);
        const wrapped = await wrapKey({ keyId, plaintextKey: dek, context: aad });
        requireValue(Buffer.isBuffer(wrapped) && wrapped.length >= 32 && wrapped.length <= 8192, 'INVALID_WRAPPED_KEY');
        const envelope = { ...identity, nonce: nonce.toString('base64'), tag: cipher.getAuthTag().toString('base64'), ciphertext: ciphertext.toString('base64'), wrappedKey: wrapped.toString('base64') };
        const serialized = canonicalJson(envelope), envelopeHash = await sha256(serialized);
        await store.putIfAbsent(keyHandle, Buffer.from(serialized));
        // A descriptor is not eligible for the database until the durable store
        // acknowledges it and a read verifies the exact encrypted envelope.
        requireValue(await sha256((await store.get(keyHandle)).toString('utf8')) === envelopeHash, 'SEALED_MINT_READBACK_FAILED');
        return { sourceMint, keyHandle, envelopeHash };
      } catch { throw new RewardError('MINT_SEAL_FAILED', 503); }
      finally { dek.fill(0); }
    },
  };
}

// Internal cryptographic adapter, available only to the restricted launch signer.
// Never expose this adapter as a general HTTP/message signing endpoint.
export function createMintVaultReader({ store, unwrapKey }) {
  requireValue(typeof store?.get === 'function' && typeof unwrapKey === 'function', 'MINT_VAULT_REQUIRED');
  return {
    async signMessage(descriptor, message) {
      validateMintDescriptor(descriptor);
      requireValue(message instanceof Uint8Array && message.length > 0 && message.length <= 1232, 'INVALID_SIGNING_MESSAGE');
      let dek, seed, partial;
      try {
        const bytes = await store.get(descriptor.keyHandle);
        requireValue(Buffer.isBuffer(bytes) && bytes.length <= maximumEnvelopeBytes, 'INVALID_SEALED_MINT');
        const serialized = bytes.toString('utf8'), envelope = JSON.parse(serialized);
        exactKeys(envelope, ['domain','version','sourceMint','keyHandle','keyId','nonce','tag','ciphertext','wrappedKey']);
        requireValue(await sha256(serialized) === descriptor.envelopeHash && canonicalJson(envelope) === serialized, 'SEALED_MINT_HASH_MISMATCH');
        requireValue(envelope.domain === domain && envelope.version === 1 && envelope.sourceMint === descriptor.sourceMint && envelope.keyHandle === descriptor.keyHandle && typeof envelope.keyId === 'string' && /^[A-Za-z0-9/_:.+=@-]{1,200}$/.test(envelope.keyId), 'SEALED_MINT_IDENTITY_MISMATCH');
        const aad = context(envelope);
        dek = await unwrapKey({ keyId: envelope.keyId, wrappedKey: decoded(envelope.wrappedKey, 32, 8192), context: aad });
        requireValue(Buffer.isBuffer(dek) && dek.length === 32, 'INVALID_UNWRAPPED_KEY');
        const decipher = createDecipheriv('aes-256-gcm', dek, decoded(envelope.nonce, 12), { authTagLength: 16 });
        decipher.setAAD(aad); decipher.setAuthTag(decoded(envelope.tag, 16));
        partial = decipher.update(decoded(envelope.ciphertext, 32));
        seed = Buffer.concat([partial, decipher.final()]);
        requireValue(mintPublicKey(seed) === descriptor.sourceMint, 'MINT_KEY_MISMATCH');
        return sign(null, message, privateKey(seed));
      } catch { throw new RewardError('MINT_SIGNING_UNAVAILABLE', 503); }
      finally { dek?.fill(0); seed?.fill(0); partial?.fill(0); }
    },
  };
}

// Reference encrypted-envelope store for a dedicated, private mounted volume.
// Production still needs encrypted backups, restore drills and separate identities.
export async function createPrivateEnvelopeStore(directory) {
  requireValue(typeof directory === 'string' && isAbsolute(directory) && normalize(directory) === directory, 'INVALID_VAULT_DIRECTORY');
  try { await lstat(directory); }
  catch (error) {
    requireValue(error.code === 'ENOENT','VAULT_DIRECTORY_UNAVAILABLE');
    await mkdir(directory, { mode: 0o700, recursive: false }).catch(error => { if (error.code !== 'EEXIST') throw new RewardError('VAULT_DIRECTORY_UNAVAILABLE', 503); });
  }
  const stat = await lstat(directory);
  requireValue(stat.isDirectory() && !stat.isSymbolicLink() && (stat.mode & 0o777) === 0o700 && stat.uid === process.getuid() && await realpath(directory) === directory, 'INSECURE_VAULT_DIRECTORY');
  const path = handle => { uuid(handle); return join(directory, `${handle}.sealed`); };
  return {
    async putIfAbsent(handle, bytes) {
      requireValue(Buffer.isBuffer(bytes) && bytes.length > 0 && bytes.length <= maximumEnvelopeBytes, 'INVALID_SEALED_MINT');
      const file = await open(path(handle), constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
      try { await file.writeFile(bytes); await file.sync(); } finally { await file.close(); }
      const parent = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      try { await parent.sync(); } finally { await parent.close(); }
    },
    async get(handle) {
      const file = await open(path(handle), constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const stat = await file.stat();
        requireValue(stat.isFile() && stat.uid === process.getuid() && (stat.mode & 0o777) === 0o600 && stat.nlink === 1 && stat.size > 0 && stat.size <= maximumEnvelopeBytes, 'INSECURE_SEALED_MINT');
        return await file.readFile();
      } finally { await file.close(); }
    },
  };
}
