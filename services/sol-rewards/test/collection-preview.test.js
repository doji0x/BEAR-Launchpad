import test from 'node:test';
import assert from 'node:assert/strict';
import { launchFixture, lockSnapshot, blockhash, BN, spl } from './launch-fixtures.js';
import { pump } from '../src/pump-adapter.js';
import { createCollectionPreview } from '../src/collection-preview.js';

async function fixture({ graduated = false, curve = '0', pool = '0', vault = '0', canDistribute = true, failed = false } = {}) {
  const f = await launchFixture(), snapshot = await lockSnapshot(f, graduated);
  snapshot.objects.curve.creatorFee = new BN(curve);
  snapshot.state[2].data = await pump.getPumpProgram(null).coder.accounts.encode('bondingCurve', snapshot.objects.curve);
  if (graduated) {
    snapshot.objects.pool.creatorFees = new BN(pool);
    snapshot.state[3].data = await pump.getPumpAmmProgram(null).coder.accounts.encode('pool', snapshot.objects.pool);
  }
  const payload = pump.getPumpProgram(null).coder.types.encode('minimumDistributableFeeEvent', { minimumRequired: new BN(1000), distributableFees: new BN(vault), canDistribute });
  let simulated = 0;
  const connection = { ...snapshot.connection,
    getMultipleAccountsInfo: async () => [snapshot.state[1], snapshot.state[3], null, snapshot.state[2]],
    getLatestBlockhash: async () => ({ blockhash, lastValidBlockHeight: 200 }),
    getMinimumBalanceForRentExemption: async () => 1000,
    simulateTransaction: async transaction => { simulated++; assert.equal(transaction.signatures[0].every(byte => byte === 0), true);
      return { value: { err: failed ? { InstructionError: [0, 'fixture'] } : null, returnData: { data: [payload.toString('base64'), 'base64'] } } }; },
  };
  return { preview: createCollectionPreview({ connection }), source: { source_mint: f.intent.sourceMint, intent: f.intent,
    manifest: f.policy, program_pins: snapshot.pins, launch_slot: '100' }, simulated: () => simulated, snapshot };
}
test('SDK preview counts unswept curve fees once without creating spendable credit', async () => {
  const f = await fixture({ curve: '20000', vault: '5000' });
  assert.deepEqual(await f.preview(f.source), { estimatedGrossLamports: '25000', spendable: false }); assert.equal(f.simulated(), 1);
});
test('graduated preview adds the SDK-omitted pool creatorFees bucket, not protocol fees', async () => {
  const f = await fixture({ graduated: true, curve: '20000', pool: '30000', vault: '5000' });
  f.snapshot.objects.pool.protocolFees = new BN(999999999);
  f.snapshot.state[3].data = await pump.getPumpAmmProgram(null).coder.accounts.encode('pool', f.snapshot.objects.pool);
  assert.deepEqual(await f.preview(f.source), { estimatedGrossLamports: '55000', spendable: false });
});
test('pool-only fees can trigger collection even when the lamport-vault SDK view is empty', async () => {
  const f = await fixture({ graduated: true, pool: '30000', canDistribute: false });
  assert.equal((await f.preview(f.source)).estimatedGrossLamports, '30000');
});
test('failed/empty curve preview cannot schedule an empty collection; non-SOL policy fails', async () => {
  const f = await fixture({ failed: true }); assert.equal((await f.preview(f.source)).estimatedGrossLamports, '0');
  f.source.manifest.quoteMint = spl.TOKEN_PROGRAM_ID.toBase58(); await assert.rejects(f.preview(f.source), /POLICY_MISMATCH/);
});
