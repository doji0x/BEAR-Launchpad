import { createPrivateKey, createPublicKey } from 'node:crypto';
import bs58 from 'bs58';
import { requireValue, RewardError } from '../../../base44/shared/solRewards/primitives.js';

const privatePrefix = Buffer.from('302e020100300506032b657004220420', 'hex');

// Only the server-side signer loads this value. Both supported encodings carry
// the full Solana 64-byte secret key, including its checked public-key suffix.
export function loadWorkerEnvironmentKey(env) {
  let bytes, der, values;
  try {
    const encoded = env?.WORKER_WALLET;
    requireValue(typeof encoded === 'string' && encoded.trim().length > 0, 'WORKER_WALLET_REQUIRED');
    requireValue(encoded.length <= 1024, 'WORKER_WALLET_INVALID');
    const value = encoded.trim();
    if (value.startsWith('[')) {
      values = JSON.parse(value);
      requireValue(Array.isArray(values) && values.length === 64 && values.every(n => Number.isInteger(n) && n >= 0 && n <= 255), 'WORKER_WALLET_INVALID');
      bytes = Buffer.from(values);
    } else bytes = bs58.decode(value);
    requireValue(bytes.length === 64, 'WORKER_WALLET_INVALID');
    der = Buffer.concat([privatePrefix, bytes.subarray(0, 32)]);
    const key = createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
    const publicBytes = createPublicKey(key).export({ format: 'der', type: 'spki' }).subarray(-32);
    requireValue(publicBytes.equals(bytes.subarray(32)), 'WORKER_WALLET_INVALID');
    return { key, workerAddress: bs58.encode(publicBytes) };
  } catch (error) {
    // JSON, base58 and crypto errors may contain the input. Never surface them.
    throw new RewardError(error instanceof RewardError && error.code === 'WORKER_WALLET_REQUIRED' ? error.code : 'WORKER_WALLET_INVALID');
  } finally {
    bytes?.fill(0); der?.fill(0);
    if (Array.isArray(values)) values.fill(0);
  }
}

export function workerAddressFromEnvironment(env = process.env) {
  return loadWorkerEnvironmentKey(env).workerAddress;
}
