import { Buffer } from 'node:buffer';
import { requireValue, RewardError } from '../primitives.js';

export function createProtocolLayouts({ BN, PublicKey, pump, pumpSwap }) {
// Explicitly reviewed prefix layouts, not a minimum-size test. SDK decoders
// alone also accept arbitrary truncations and silently ignore future fields.
// See compatibility.json for source identities; program pins remain mandatory.
const ACCOUNT_LAYOUTS = Object.freeze({
  pool: Object.freeze([211, 243, 244, 245, 261, 270, 271, 287, 300]),
  bondingCurve: Object.freeze([49, 81, 82, 83, 115, 124, 125, 141, 151, 166, 206]),
  global: Object.freeze([1045, 1054, 1087, 1088, 1096, 1104]),
});
const definitions = {
  pool: { owner: pump.PUMP_AMM_PROGRAM_ID, discriminator: [241,154,109,4,17,177,109,188], decode: info => pumpSwap.PUMP_AMM_SDK.decodePool(info) },
  bondingCurve: { owner: pump.PUMP_PROGRAM_ID, discriminator: [23,183,248,55,96,216,172,96], decode: info => pump.PUMP_SDK.decodeBondingCurve(info) },
  global: { owner: pump.PUMP_PROGRAM_ID, discriminator: [167,232,232,177,200,108,114,127], decode: info => pump.PUMP_SDK.decodeGlobal(info) },
};

function decode(info, type) {
  const definition = definitions[type];
  requireValue(info?.owner?.equals(definition.owner) && info.executable === false, 'PROTOCOL_ACCOUNT_OWNER_MISMATCH');
  requireValue(Buffer.isBuffer(info.data) && ACCOUNT_LAYOUTS[type].includes(info.data.length), 'UNSUPPORTED_PROTOCOL_ACCOUNT_LAYOUT');
  requireValue(info.data.subarray(0, 8).equals(Buffer.from(definition.discriminator)), 'PROTOCOL_ACCOUNT_DISCRIMINATOR_MISMATCH');
  // The reviewed 300-byte pool has 13 reserved bytes, not additional fields.
  if (type === 'pool' && info.data.length === 300) requireValue(info.data.subarray(287).every(byte => byte === 0), 'UNSUPPORTED_PROTOCOL_ACCOUNT_LAYOUT');
  try { return definition.decode(info); }
  catch { throw new RewardError('PROTOCOL_ACCOUNT_DECODE_FAILED'); }
}

const decodePoolAccount = info => decode(info, 'pool');

function decodeCurveAccount(info) {
  const curve = decode(info, 'bondingCurve');
  // Public IDL e244b35 adds these after the pinned SDK's 166-byte prefix.
  // Missing fields on historical layouts are defaults, not inferred evidence.
  return { ...curve, createdAtSlot: new BN(info.data.length === 206 ? info.data.readBigUInt64LE(166).toString() : '0'),
    taxExemptCreator: info.data.length === 206 ? new PublicKey(info.data.subarray(174,206)) : PublicKey.default };
}

function decodeGlobalAccount(info) {
  const global = decode(info, 'global');
  return { ...global,
    minConfigurableCreatorFeeBps: new BN(info.data.length >= 1096 ? info.data.readBigUInt64LE(1088).toString() : '0'),
    block0TaxBps: new BN(info.data.length === 1104 ? info.data.readBigUInt64LE(1096).toString() : '0') };
}

return { ACCOUNT_LAYOUTS, decodePoolAccount, decodeCurveAccount, decodeGlobalAccount };
}
