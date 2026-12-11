import { createCipheriv,createDecipheriv,randomBytes } from 'node:crypto';
import { requireValue,RewardError } from '../../../base44/shared/solRewards/primitives.js';
import { createPrivateEnvelopeStore,createMintVaultReader,createMintVaultWriter } from './mint-vault.js';

// Explicit server-held custody option; never a fallback from a managed KMS.
// The separate wrapping secret must be backed up outside the envelope volume.
export function createEnvironmentMintWrapping({ encodedKey,keyId }) {
  let key;
  try {
    requireValue(typeof encodedKey === 'string' && /^[A-Za-z0-9+/]{43}=$/.test(encodedKey) && typeof keyId === 'string' && /^[A-Za-z0-9/_:.+=@-]{1,200}$/.test(keyId),'MINT_WRAPPING_KEY_REQUIRED');
    key = Buffer.from(encodedKey,'base64');
    requireValue(key.length === 32 && key.toString('base64') === encodedKey,'MINT_WRAPPING_KEY_REQUIRED');
  } catch { key?.fill(0); throw new RewardError('MINT_WRAPPING_KEY_REQUIRED'); }
  let destroyed = false;
  const check = input => requireValue(!destroyed && input.keyId === keyId && Buffer.isBuffer(input.context),'MINT_WRAPPING_UNAVAILABLE');
  return {
    async wrapKey(input) {
      try {
        check(input); requireValue(Buffer.isBuffer(input.plaintextKey) && input.plaintextKey.length === 32,'MINT_WRAPPING_UNAVAILABLE');
        const nonce = randomBytes(12),cipher = createCipheriv('aes-256-gcm',key,nonce); cipher.setAAD(input.context);
        return Buffer.concat([nonce,cipher.update(input.plaintextKey),cipher.final(),cipher.getAuthTag()]);
      } catch { throw new RewardError('MINT_WRAPPING_UNAVAILABLE'); }
    },
    async unwrapKey(input) {
      try {
        check(input); requireValue(Buffer.isBuffer(input.wrappedKey) && input.wrappedKey.length === 60,'MINT_WRAPPING_UNAVAILABLE');
        const decipher = createDecipheriv('aes-256-gcm',key,input.wrappedKey.subarray(0,12));
        decipher.setAAD(input.context); decipher.setAuthTag(input.wrappedKey.subarray(44));
        return Buffer.concat([decipher.update(input.wrappedKey.subarray(12,44)),decipher.final()]);
      } catch { throw new RewardError('MINT_WRAPPING_UNAVAILABLE'); }
    },
    destroy() { key.fill(0); destroyed = true; },
  };
}
export async function createEnvironmentMintVault({ directory,encodedKey,keyId }) {
  const provider = createEnvironmentMintWrapping({ encodedKey,keyId });
  try {
    const store = await createPrivateEnvelopeStore(directory);
    return { reader: createMintVaultReader({ store,unwrapKey: provider.unwrapKey }),
      writer: createMintVaultWriter({ store,wrapKey: provider.wrapKey,keyId }),destroy: provider.destroy };
  } catch { provider.destroy(); throw new RewardError('MINT_VAULT_REQUIRED'); }
}
