import { createRequire } from 'node:module';
import { address, atomic, canonicalJson, exactKeys, hashValue, MAX_U64, requireValue, sha256 } from '../../../base44/shared/solRewards/primitives.js';
import { pump } from './pump-adapter.js';
const require = createRequire(import.meta.url);
const { PublicKey } = require('@solana/web3.js');
const loader = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111');
export const LOCK_PROGRAM_IDS = [pump.PUMP_PROGRAM_ID, pump.PUMP_FEE_PROGRAM_ID, pump.PUMP_AMM_PROGRAM_ID].map(k => k.toBase58());

// These hashes cover raw account bytes, including loader metadata/upgrade authority.
export async function bytesHash(bytes) {
  return Buffer.from(await crypto.subtle.digest('SHA-256', bytes)).toString('hex');
}
export function programPinKeys(pins) {
  requireValue(Array.isArray(pins) && pins.length === 3, 'PROGRAM_PINS_REQUIRED');
  for (const pin of pins) {
    exactKeys(pin, ['programId', 'programDataAddress', 'programDataHash', 'deploymentSlot']);
    address(pin.programId); address(pin.programDataAddress); hashValue(pin.programDataHash);
    atomic(pin.deploymentSlot, { max: MAX_U64 });
    const derived = PublicKey.findProgramAddressSync([new PublicKey(pin.programId).toBuffer()], loader)[0];
    requireValue(LOCK_PROGRAM_IDS.includes(pin.programId) && derived.equals(new PublicKey(pin.programDataAddress)), 'INVALID_PROGRAM_PIN');
  }
  requireValue(new Set(pins.map(pin => pin.programId)).size === 3, 'PROGRAM_PINS_REQUIRED');
  return pins.flatMap(pin => [new PublicKey(pin.programId), new PublicKey(pin.programDataAddress)]);
}
export async function assertProgramSnapshot(pins, accounts) {
  programPinKeys(pins);
  requireValue(accounts.length === 6, 'INVALID_PROGRAM_SNAPSHOT');
  for (let i = 0; i < pins.length; i++) {
    const program = accounts[i * 2], data = accounts[i * 2 + 1], pin = pins[i];
    requireValue(program?.owner.equals(loader) && program.executable && program.data.length === 36 && program.data.readUInt32LE(0) === 2 && new PublicKey(program.data.subarray(4, 36)).equals(new PublicKey(pin.programDataAddress)), 'INVALID_PROGRAM_ACCOUNT');
    requireValue(data?.owner.equals(loader) && !data.executable && data.data.length >= 45 && data.data.readUInt32LE(0) === 3 && data.data.readBigUInt64LE(4).toString() === pin.deploymentSlot && [0, 1].includes(data.data[12]), 'PROGRAM_DEPLOYMENT_CHANGED');
    requireValue(await bytesHash(data.data) === pin.programDataHash, 'PROGRAM_DEPLOYMENT_CHANGED');
  }
  return sha256(canonicalJson([...pins].sort((a, b) => a.programId.localeCompare(b.programId))));
}
export function assertSnapshot(response, minimumSlot, count, code) {
  requireValue(Number.isSafeInteger(minimumSlot) && minimumSlot >= 0 && Number.isSafeInteger(response?.context?.slot) && response.context.slot >= minimumSlot && response.value?.length === count, code);
}
export async function verifyProgramPins(connection, pins, minimumSlot = 0) {
  const response = await connection.getMultipleAccountsInfoAndContext(programPinKeys(pins), { commitment: 'finalized', minContextSlot: minimumSlot });
  assertSnapshot(response, minimumSlot, 6, 'STALE_PROGRAM_SNAPSHOT');
  return { deploymentHash: await assertProgramSnapshot(pins, response.value), slot: response.context.slot };
}
