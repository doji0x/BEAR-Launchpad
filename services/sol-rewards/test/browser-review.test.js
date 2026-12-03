import test from 'node:test';
import assert from 'node:assert/strict';
import { createSolLaunchReviewer } from '../../../src/lib/solRewardsLaunchReview.js';
import { pump } from '../src/pump-adapter.js';
import { buildAtomicLaunch, MAINNET_GENESIS } from '../src/launch.js';
import { launchFixture, fixtureTable, lookupInfo, web3, spl, BN, blockhash } from './launch-fixtures.js';
import { publicKey } from './fixtures.js';
const reviewer = createSolLaunchReviewer({ pump, web3, spl, BN });

test('independent browser rebuild agrees with backend and rejects message or local policy changes', async () => {
  const f = await launchFixture(), tables = [await fixtureTable(f)], built = await buildAtomicLaunch({ ...f, blockhash, lookupTables: tables });
  const args = { ...f, ...built, walletAddress: f.intent.walletAddress, lookupTables: tables, expectedMessageHash: built.messageHash };
  assert.equal((await reviewer.review(args)).messageHash, built.messageHash);
  for (const patch of [{ walletAddress: publicKey('wrong-wallet') }, { policy: { ...f.policy, treasuryAddress: publicKey('wrong-treasury') } },
    { policy: { ...f.policy, creatorRewardSharesBps: { treasury: 1500, worker: 8500 } } }, { policy: { ...f.policy, holderRewards: true } },
    { intent: { ...f.intent, name: 'Different' } }, { expectedMessageHash: 'c'.repeat(64) }]) {
    await assert.rejects(reviewer.review({ ...args, ...patch }));
  }
  const changed = web3.VersionedTransaction.deserialize(built.transaction.serialize());
  changed.message.compiledInstructions.splice(4,1);
  await assert.rejects(reviewer.review({ ...args, transaction: changed }), /UNAPPROVED_LAUNCH_MESSAGE/);
});

test('browser independently loads actual frozen lookup indices and rejects expired/foreign-chain review', async () => {
  const f = await launchFixture(), table = await fixtureTable(f), built = await buildAtomicLaunch({ ...f, blockhash, lookupTables: [table] });
  const connection = { getGenesisHash: async () => MAINNET_GENESIS, getBlockHeight: async () => 100, getMultipleAccountsInfoAndContext: async () => ({ context: { slot: 102 }, value: [lookupInfo(table)] }) };
  const args = { ...f, ...built, walletAddress: f.intent.walletAddress, expectedMessageHash: built.messageHash, connection, minimumSlot: 100, lastValidBlockHeight: '200' };
  assert.equal((await reviewer.reviewFromRpc(args)).messageHash, built.messageHash);
  await assert.rejects(reviewer.reviewFromRpc({ ...args, lastValidBlockHeight: '99' }), /LAUNCH_APPROVAL_EXPIRED/);
  await assert.rejects(reviewer.reviewFromRpc({ ...args, connection: { ...connection, getGenesisHash: async () => 'devnet' } }), /WRONG_CLUSTER/);
  table.state.addresses.reverse();
  await assert.rejects(reviewer.reviewFromRpc(args));
});
