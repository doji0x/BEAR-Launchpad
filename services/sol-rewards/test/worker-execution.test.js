import test from 'node:test';
import assert from 'node:assert/strict';
import { workerFixture,purchaseExecution,tokenInfo } from './worker-fixtures.js';
import { checkWorkerFresh,prepareWorkerTransaction } from '../src/worker-builder.js';
import { proveWorkerSettlement } from '../src/worker-settlement.js';
import { readWorkerMarket } from '../src/worker-market.js';
import { spl,key } from './launch-fixtures.js';
const market=f=>readWorkerMarket(f.connection,{targetMint:f.reservation.target_mint,workerAddress:f.reservation.worker_address,programPins:f.source.program_pins,minimumSlot:100});

for(const options of [{purpose:'child'},{purpose:'official'},{purpose:'child',graduated:true},{purpose:'official',graduated:true,legacy:true}]) {
  test(`SDK exact-output buy and atomic burn: ${JSON.stringify(options)}`,async()=>{
    const f=await workerFixture(options),row=await f.prepare();assert.ok(row.prepared.transaction.serialize().length<=1232);
    await checkWorkerFresh(f.connection,row,f.source);await purchaseExecution(f,row);
    const p=await proveWorkerSettlement({connection:f.connection,row,source:f.source,signature:row.signature,slot:'501'});
    assert.equal(p.settlement.outcome,'succeeded');assert.equal(p.settlement.burnedUnits,row.terms.tokenUnits);assert.equal(p.settlement.principalLamports,row.terms.expectedPrincipalLamports);
    assert.equal(p.settlement.rentLamports,'1000');assert.equal(p.evidence.creditLamports,'0');
  });
}
test('failed atomic burn charges only the finalized fee and releases no principal as spent',async()=>{
  const f=await workerFixture(),row=await f.prepare();await purchaseExecution(f,row,{failed:true});
  const p=await proveWorkerSettlement({connection:f.connection,row,source:f.source,signature:row.signature,slot:'501'});
  assert.equal(p.settlement.principalLamports,'0');assert.equal(p.settlement.burnedUnits,'0');assert.equal(p.evidence.debitLamports,'5000');
});
test('collection is sweep then payout even when the creator vault currently holds zero',async()=>{
  const f=await workerFixture({purpose:'collection'}),row=await f.prepare();await checkWorkerFresh(f.connection,row,f.source);
  assert.equal(row.terms.principalLamports,'0');assert.equal(row.terms.targetMint,null);assert.equal(row.prepared.transaction.message.compiledInstructions.length,4);
});
test('graduated collection sweeps curve and pool and consolidates before distribution, even at zero token supply',async()=>{
  const f=await workerFixture({purpose:'collection',graduated:true});f.snapshot.state[0].data.writeBigUInt64LE(0n,36);
  const row=await f.prepare();await checkWorkerFresh(f.connection,row,f.source);assert.equal(row.terms.graduated,true);assert.equal(row.prepared.transaction.message.compiledInstructions.length,6);
});
test('a shared official-token ATA preserves preexisting units while the newly bought amount burns',async()=>{
  const f=await workerFixture({purpose:'official',graduated:true,legacy:true}),mint=key(f.reservation.target_mint),ata=spl.getAssociatedTokenAddressSync(mint,f.wallet.publicKey);
  f.map.set(ata.toBase58(),tokenInfo(mint,f.wallet.publicKey,123456n));const row=await f.prepare();assert.equal(row.terms.createBaseAta,false);
  await purchaseExecution(f,row);const proof=await proveWorkerSettlement({connection:f.connection,row,source:f.source,signature:row.signature,slot:'501'});
  assert.equal(proof.settlement.burnedUnits,row.terms.tokenUnits);
});
test('tampered messages, expiry, fee/rent caps and simulation failure fail before signing',async()=>{
  const f=await workerFixture(),row=await f.prepare();
  await assert.rejects(checkWorkerFresh(f.connection,{...row,message_hash:'0'.repeat(64)},f.source),/WORKER_APPROVAL_CORRUPTED/);
  f.state.height=601;await assert.rejects(checkWorkerFresh(f.connection,row,f.source),/WORKER_APPROVAL_EXPIRED/);f.state.height=500;
  f.state.fee=10001;await assert.rejects(checkWorkerFresh(f.connection,row,f.source),/TRANSACTION_FEE_LIMIT/);f.state.fee=5000;
  f.state.simulationError={InstructionError:[3,'Custom']};await assert.rejects(checkWorkerFresh(f.connection,row,f.source),/WORKER_SIMULATION_FAILED/);f.state.simulationError=null;
  await assert.rejects(prepareWorkerTransaction({connection:f.connection,source:f.source,reservation:{...f.reservation,rent_ceiling_lamports:'1'},lookupAddresses:[f.table.key.toBase58()]}),/TRANSACTION_RENT_LIMIT/);
});
test('unrelated WSOL, mutable mint authority and wrong token accounts cannot enter a buy',async()=>{
  const f=await workerFixture({graduated:true}),quote=spl.getAssociatedTokenAddressSync(spl.NATIVE_MINT,f.wallet.publicKey);
  f.map.set(quote.toBase58(),tokenInfo(spl.NATIVE_MINT,f.wallet.publicKey,50n));await assert.rejects(market(f),/WORKER_WSOL_ACCOUNT_OCCUPIED/);f.map.delete(quote.toBase58());
  const mint=f.map.get(f.reservation.target_mint);mint.data.writeUInt32LE(1,0);f.wallet.publicKey.toBuffer().copy(mint.data,4);
  await assert.rejects(market(f),/UNSUPPORTED_BURN_MINT/);
});
test('finalized token balances and actual bought amount must match the burn, not just its signed instruction',async()=>{
  const f=await workerFixture(),row=await f.prepare();await purchaseExecution(f,row,{burnDelta:1n});
  await assert.rejects(proveWorkerSettlement({connection:f.connection,row,source:f.source,signature:row.signature,slot:'501'}),/BOUGHT_BURNED_MISMATCH/);
});
test('failed transaction metadata with hidden debit is held',async()=>{
  const f=await workerFixture(),row=await f.prepare(),tx=await purchaseExecution(f,row,{failed:true});tx.meta.postBalances[1]=1;
  await assert.rejects(proveWorkerSettlement({connection:f.connection,row,source:f.source,signature:row.signature,slot:'501'}),/FAILED_TRANSACTION_BALANCE_MISMATCH/);
});
