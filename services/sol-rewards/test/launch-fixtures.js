import { createRequire } from 'node:module';
import { completePolicy, mint, publicKey } from './fixtures.js';
import { validatePolicy } from '../../../base44/shared/solRewards/policy.js';
import { pump } from '../src/pump-adapter.js';
import { launchInstructions, lookupAddressesFor, MAINNET_GENESIS } from '../src/launch.js';
import { bytesHash, LOCK_PROGRAM_IDS } from '../src/program-pins.js';
const require = createRequire(import.meta.url);
export const web3 = require('@solana/web3.js'), spl = require('@solana/spl-token'), BN = require('bn.js');
export const key = value => new web3.PublicKey(value);
export const blockhash = publicKey('blockhash');
export async function launchFixture(overrides = {}) {
  const policy = completePolicy();
  const intent = { requestId: crypto.randomUUID(), sourceMint: mint(42), walletAddress: publicKey('creator'), policyHash: (await validatePolicy(policy)).policyHash,
    name: 'Fixture', symbol: 'TEST', metadataUri: 'https://example.invalid/fixture.json', firstBuy: null, computeUnits: 600000, priorityMicroLamports: '1000', ...overrides };
  return { policy, intent };
}
export function lookupTable(addresses, overrides = {}) {
  return new web3.AddressLookupTableAccount({ key: key(publicKey('lookup')), state: { deactivationSlot: 2n ** 64n - 1n, lastExtendedSlot: 50, lastExtendedSlotStartIndex: 0, authority: undefined, addresses: addresses.map(key), ...overrides } });
}
export async function fixtureTable(fixture, { stable = false } = {}) {
  const first = lookupAddressesFor(await launchInstructions(fixture.intent, fixture.policy, 'create_lock'));
  const second = stable ? lookupAddressesFor(await launchInstructions({ ...fixture.intent, sourceMint: mint(43), walletAddress: publicKey('other-wallet') }, fixture.policy, 'create_lock')) : first;
  return lookupTable(first.filter(k => second.includes(k)));
}
export function lookupInfo(table) {
  const data = Buffer.alloc(56 + table.state.addresses.length * 32);
  data.writeUInt32LE(1); data.writeBigUInt64LE(table.state.deactivationSlot, 4); data.writeBigUInt64LE(BigInt(table.state.lastExtendedSlot), 12);
  data[20] = table.state.lastExtendedSlotStartIndex;
  data[21] = table.state.authority ? 1 : 0;
  if (table.state.authority) table.state.authority.toBuffer().copy(data, 22);
  table.state.addresses.forEach((address, i) => address.toBuffer().copy(data, 56 + i * 32));
  return info(web3.AddressLookupTableProgram.programId, data);
}
export const info = (owner, data, executable = false) => ({ owner, data, executable, lamports: 1000000, rentEpoch: 0 });
export async function programFixtures() {
  const loader = key('BPFLoaderUpgradeab1e11111111111111111111111'), pins = [], accounts = [];
  for (const id of LOCK_PROGRAM_IDS) {
    const programId = key(id), dataKey = web3.PublicKey.findProgramAddressSync([programId.toBuffer()], loader)[0];
    const programData = Buffer.alloc(64); programData.writeUInt32LE(3); programData.writeBigUInt64LE(10n, 4); programData[12] = 1;
    key(publicKey('upgrade-authority')).toBuffer().copy(programData, 13);
    const program = Buffer.alloc(36); program.writeUInt32LE(2); dataKey.toBuffer().copy(program, 4);
    pins.push({ programId: id, programDataAddress: dataKey.toBase58(), programDataHash: await bytesHash(programData), deploymentSlot: '10' });
    accounts.push(info(loader, program, true), info(loader, programData));
  }
  return { pins, accounts };
}
export function lockedObjects(fixture, graduated = false) {
  const source = key(fixture.intent.sourceMint), configKey = pump.feeSharingConfigPda(source);
  return { mint: fixture.intent.sourceMint, policy: fixture.policy,
    config: { bump: 255, version: 2, status: { active: {} }, mint: source, admin: key(fixture.intent.walletAddress), adminRevoked: true,
      shareholders: [{ address: key(fixture.policy.treasuryAddress), shareBps: 1000 }, { address: key(fixture.policy.workerAddress), shareBps: 9000 }] },
    curve: { virtualTokenReserves: new BN('1000000000000000'), virtualQuoteReserves: new BN('30000000000'), realTokenReserves: new BN('800000000000000'), realQuoteReserves: new BN(0), tokenTotalSupply: new BN('1000000000000000'), complete: graduated,
      creator: configKey, isMayhemMode: false, isCashbackCoin: false, quoteMint: web3.PublicKey.default, creatorFeeBps: new BN(0), canEditCreatorFee: false, isHolderReward: false, creatorFee: new BN(0), protocolFees: new BN(0), depth: 0,
      initialVirtualQuoteReserves: new BN('30000000000'), postCompleteBaseOut: new BN(0), postCompleteQuoteIn: new BN(0) },
    mintState: { isInitialized: true, decimals: 6, mintAuthority: null, freezeAuthority: null, supply: 1000000000000000n },
    pool: graduated ? { poolBump: 255, index: 0, creator: pump.pumpPoolAuthorityPda(source), baseMint: source, quoteMint: spl.NATIVE_MINT, lpMint: key(publicKey('lp')), poolBaseTokenAccount: key(publicKey('pool-base')), poolQuoteTokenAccount: key(publicKey('pool-quote')), lpSupply: new BN(100), coinCreator: configKey,
      isMayhemMode: false, isCashbackCoin: false, virtualQuoteReserves: new BN(0), creatorFeeBps: new BN(0), canEditCreatorFee: false, isHolderReward: false, protocolFees: new BN(0), creatorFees: new BN(0) } : null };
}
export async function lockSnapshot(fixture, graduated = false) {
  const objects = lockedObjects(fixture, graduated), mintData = Buffer.alloc(spl.MINT_SIZE);
  spl.MintLayout.encode({ mintAuthorityOption: 0, mintAuthority: web3.PublicKey.default, supply: objects.mintState.supply, decimals: 6, isInitialized: true, freezeAuthorityOption: 0, freezeAuthority: web3.PublicKey.default }, mintData);
  const state = [info(spl.TOKEN_2022_PROGRAM_ID, mintData), info(pump.PUMP_FEE_PROGRAM_ID, await pump.getPumpFeeProgram(null).coder.accounts.encode('sharingConfig', objects.config)),
    info(pump.PUMP_PROGRAM_ID, await pump.getPumpProgram(null).coder.accounts.encode('bondingCurve', objects.curve)), objects.pool ? info(pump.PUMP_AMM_PROGRAM_ID, await pump.getPumpAmmProgram(null).coder.accounts.encode('pool', objects.pool)) : null];
  const programs = await programFixtures();
  return { ...programs, state, objects, connection: { getGenesisHash: async () => MAINNET_GENESIS,
    getMultipleAccountsInfoAndContext: async keys => { if (keys.length !== 10) throw new Error('EXPECTED_SINGLE_BANK_SNAPSHOT'); return { context: { slot: 100 }, value: [...state, ...programs.accounts] }; } } };
}
