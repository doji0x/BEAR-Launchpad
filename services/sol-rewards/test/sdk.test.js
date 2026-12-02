import test from 'node:test';
import assert from 'node:assert/strict';
import { PublicKey } from '@solana/web3.js';
import { buildSharingInstructions, pump, pumpSwap } from '../src/pump-adapter.js';
import { completePolicy, mint, publicKey } from './fixtures.js';

test('pinned official SDK constructs SOL create and final exact two-recipient shares offline', async () => {
  const policy = completePolicy(), creator = publicKey('creator'), sourceMint = mint(0);
  const create = await pump.PUMP_SDK.createV2Instruction({ mint: new PublicKey(sourceMint), creator: new PublicKey(creator), user: new PublicKey(creator), name: 'Fixture', symbol: 'TEST', uri: 'https://example.invalid/fixture.json', mayhemMode: false, cashback: false, holderReward: false });
  assert.equal(pump.getPumpProgram(null).coder.instruction.decode(create.data).name, 'createV2');
  const instructions = await buildSharingInstructions({ mint: sourceMint, creator, policy });
  const coder = pump.getPumpFeeProgram(null).coder.instruction;
  assert.equal(coder.decode(instructions[0].data).name, 'createFeeSharingConfig');
  const update = coder.decode(instructions[1].data);
  assert.equal(update.name, 'updateFeeSharesV2');
  assert.deepEqual(update.data.shareholders.map(s => [s.address.toBase58(), s.shareBps]), [[policy.treasuryAddress, 1000], [policy.workerAddress, 9000]]);
  assert.ok(pumpSwap.PUMP_AMM_SDK);
  assert.equal(pump.getPumpFeeProgram(null).idl.errors.find(e => e.name.toLowerCase() === 'sharingconfigadminrevoked').code, 6009);
});
test('builder rejects unset targets and invalid suffix without RPC or signing', async () => {
  const policy = completePolicy(); policy.officialMint = null;
  await assert.rejects(buildSharingInstructions({ mint: mint(0), creator: publicKey('creator'), policy }), /POLICY_INCOMPLETE/);
  await assert.rejects(buildSharingInstructions({ mint: publicKey('wrong-suffix'), creator: publicKey('creator'), policy: completePolicy() }), /INVALID_MINT_SUFFIX/);
});
