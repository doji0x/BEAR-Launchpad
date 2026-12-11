import test from 'node:test';
import assert from 'node:assert/strict';
import { createLaunchQuote } from '../src/launch-quote.js';
import { workerFixture } from './worker-fixtures.js';
import { pump } from '../src/pump-adapter.js';

test('initial SOL buy uses pinned SDK fees and capped integer output from a verified program snapshot', async () => {
  const f = await workerFixture(),quote = createLaunchQuote({ connection: f.connection,programPins: f.source.program_pins });
  // Supported pre-tax deployment. The separate test covers the newer live tax.
  const globalInfo = f.map.get(pump.GLOBAL_PDA.toBase58());
  if (globalInfo.data.length === 1104) globalInfo.data.writeBigUInt64LE(0n,1096);
  const result = await quote({ quoteLamports: '1000000',policy: f.f.policy });
  assert.equal(result.quoteLamports,'1000000'); assert.ok(BigInt(result.minimumTokens) > 0n);
  await assert.rejects(quote({ quoteLamports: '999999999999',policy: f.f.policy }),/FIRST_BUY_CAP_EXCEEDED/);
  f.map.get(pump.PUMP_FEE_CONFIG_PDA.toBase58()).data[0] ^= 1;
  await assert.rejects(quote({ quoteLamports: '1000000',policy: f.f.policy }),/FIRST_BUY_UNAVAILABLE/);
});
test('new block-zero tax and unavailable quote state do not silently change the initial buy', async () => {
  const f = await workerFixture(),info = f.map.get(pump.GLOBAL_PDA.toBase58()),extended = Buffer.alloc(1104); info.data.copy(extended); extended.writeBigUInt64LE(100n,1096); info.data = extended;
  await assert.rejects(createLaunchQuote({ connection: f.connection,programPins: f.source.program_pins })({ quoteLamports: '1000000',policy: f.f.policy }),/FIRST_BUY_UNAVAILABLE/);
});
