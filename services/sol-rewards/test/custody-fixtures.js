import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { mintPublicKey, createMintVaultWriter, createMintVaultReader } from '../src/mint-vault.js';

// Deliberately PUBLIC, deterministically derived cryptographic TEST VECTOR.
// This is not production entropy, inventory or a funded wallet. Never fund it.
// The counter alone is sufficient for anyone to reproduce the signing material.
export const PUBLIC_BULL_TEST_MINT = '5SStcWggMhJNajPY2ZPuBH6YXnYMwfwcEWyWC8Q3BULL';
export const publicTestSeed = () => createHash('sha256').update('bullpad-PUBLIC-test-vector-v1:9053962').digest();

export function memoryEnvelopeStore() {
  const envelopes = new Map();
  return { envelopes,
    async putIfAbsent(handle,bytes) { if (envelopes.has(handle)) throw new Error('DUPLICATE_ENVELOPE'); envelopes.set(handle,Buffer.from(bytes)); },
    async get(handle) { if (!envelopes.has(handle)) throw new Error('MISSING_ENVELOPE'); return Buffer.from(envelopes.get(handle)); },
  };
}
export function testWrappingProvider() {
  // Test-only in-memory KEK. Production must supply managed KMS/HSM adapters.
  const kek = randomBytes(32);
  return {
    async wrapKey({ plaintextKey,context }) {
      const nonce = randomBytes(12),cipher = createCipheriv('aes-256-gcm',kek,nonce);
      cipher.setAAD(context);
      return Buffer.concat([nonce,cipher.update(plaintextKey),cipher.final(),cipher.getAuthTag()]);
    },
    async unwrapKey({ wrappedKey,context }) {
      const decipher = createDecipheriv('aes-256-gcm',kek,wrappedKey.subarray(0,12));
      decipher.setAAD(context); decipher.setAuthTag(wrappedKey.subarray(-16));
      return Buffer.concat([decipher.update(wrappedKey.subarray(12,-16)),decipher.final()]);
    },
    destroy() { kek.fill(0); },
  };
}
export async function testVault(store = memoryEnvelopeStore()) {
  const provider = testWrappingProvider(), writer = createMintVaultWriter({ store,wrapKey: provider.wrapKey,keyId: 'test-only-managed-key' });
  const reader = createMintVaultReader({ store,unwrapKey: provider.unwrapKey });
  const seed = publicTestSeed();
  let descriptor;
  try {
    if (mintPublicKey(seed) !== PUBLIC_BULL_TEST_MINT) throw new Error('WRONG_PUBLIC_TEST_VECTOR');
    descriptor = await writer.seal(seed);
  } finally { seed.fill(0); }
  return { store,provider,writer,reader,descriptor };
}
