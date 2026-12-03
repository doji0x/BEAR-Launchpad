// Shared by Base44 and the dedicated Node worker. No network or signing here.
export class RewardError extends Error {
  constructor(code, status = 400) {
    super(code);
    this.name = 'RewardError';
    this.code = code;
    this.status = status;
  }
}

export function requireValue(condition, code = 'INVALID_INPUT') {
  if (!condition) throw new RewardError(code);
}

export function exactKeys(value, keys) {
  requireValue(value !== null && typeof value === 'object' && !Array.isArray(value));
  requireValue([Object.prototype, null].includes(Object.getPrototypeOf(value)));
  requireValue(Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key)), 'INVALID_FIELDS');
}

export const MAX_TOTAL = 10n ** 78n - 1n;
export const MAX_U64 = 2n ** 64n - 1n;
export function atomic(value, { positive = false, max = MAX_TOTAL } = {}) {
  requireValue(typeof value === 'string' && /^(0|[1-9][0-9]{0,77})$/.test(value), 'INVALID_AMOUNT');
  const amount = BigInt(value);
  requireValue(amount <= max && (!positive || amount > 0n), 'INVALID_AMOUNT');
  return amount;
}

const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
export function base58Bytes(value, expectedBytes) {
  requireValue(typeof value === 'string' && value.length > 0 && value.length <= Math.ceil(expectedBytes * 1.38), 'INVALID_BASE58');
  let number = 0n;
  for (const character of value) {
    const digit = alphabet.indexOf(character);
    requireValue(digit !== -1, 'INVALID_BASE58');
    number = number * 58n + BigInt(digit);
  }
  let bytes = 0;
  while (number > 0n) { bytes++; number >>= 8n; }
  const leading = value.match(/^1*/)[0].length;
  requireValue(bytes + leading === expectedBytes, 'INVALID_BASE58');
  return value;
}
export const address = value => base58Bytes(value, 32);
export const signature = value => base58Bytes(value, 64);
export function hashValue(value) {
  requireValue(typeof value === 'string' && /^[a-f0-9]{64}$/.test(value), 'INVALID_HASH');
  return value;
}
export function uuid(value) {
  requireValue(typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value), 'INVALID_ID');
  return value;
}
export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
}
export async function sha256(value) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
}
export function freezeDeep(value) {
  if (value && typeof value === 'object') { Object.values(value).forEach(freezeDeep); Object.freeze(value); }
  return value;
}
