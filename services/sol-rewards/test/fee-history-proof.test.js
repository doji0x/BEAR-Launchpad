import test from 'node:test';
import assert from 'node:assert/strict';
import { fundingFixture } from './funding-fixtures.js';
import { historyTransaction,historyFloors } from './history-fixtures.js';
import { finalizedTransaction } from '../src/chain-evidence.js';
import { feeHistoryAccounts,replayFeeHistory } from '../src/fee-history-proof.js';
import { verifyRewardTransaction } from '../src/reward-proof.js';
import bs58 from 'bs58';
import { pump } from '../src/pump-adapter.js';
import { web3,spl,key,BN,blockhash } from './launch-fixtures.js';

async function inspect(f,tx,prior={},floors=historyFloors(f.intent.sourceMint)) {
  const signature=tx.transaction.signatures[0],connection={...f.connection,getTransaction:async()=>tx};
  const chain=await finalizedTransaction(connection,signature,tx.slot.toString());
  const payout=await verifyRewardTransaction({...f.args,connection,signature,expectedSlot:tx.slot.toString()});
  return replayFeeHistory({chain,sourceMint:f.intent.sourceMint,prior,floors,payouts:payout.distributions});
}
test('a standalone later payout can qualify an earlier creator sweep once, preserving donation separation',async()=>{
  const f=await fundingFixture({donation:50000n}),a=feeHistoryAccounts(f.intent.sourceMint);
  const sweep=historyTransaction(f,[0,1],{pre:{[a.vault]:50000n},post:{[a.vault]:60000n}});
  const first=await inspect(f,sweep);assert.equal(first.state[a.vault].known,'10000');
  const payout=historyTransaction(f,[0,2],{slot:201,pre:{[a.vault]:60000n},post:{[a.vault]:0n}});
  const second=await inspect(f,payout,first.state);assert.equal(second.qualifications[0].qualifiedWorkerLamports,'9000');assert.equal(second.state[a.vault].known,'0');
  await assert.rejects(inspect(f,payout,second.state),/FEE_HISTORY_DISCONTINUITY/);
});
test('curve vault rent stays protected while the creator fee above its floor is attributed',async()=>{
  const f=await fundingFixture(),a=feeHistoryAccounts(f.intent.sourceMint),floors={...historyFloors(f.intent.sourceMint),[a.vault]:'890880'};
  const tx=historyTransaction(f,[0,1,2],{pre:{[a.vault]:890880n},post:{[a.vault]:890880n}});
  const result=await inspect(f,tx,{},floors);assert.equal(result.qualifications[0].qualifiedWorkerLamports,'9000');assert.equal(result.state[a.vault].balance,'890880');
});
test('pool WSOL fees keep their identity through close, consolidation and a later payout without qualifying rent',async()=>{
  const rent=2039280n,forward=rent+10200n;
  const f=await fundingFixture({graduated:true,curveFee:0n,poolFee:10000n,forwarded:forward,openingAuthority:200,openingAta:Number(rent)}),a=feeHistoryAccounts(f.intent.sourceMint);
  const floors={...historyFloors(f.intent.sourceMint),[a.ata]:rent.toString()};
  const sweep=historyTransaction(f,[0,1,2],{pre:{[a.authority]:200n,[a.ata]:rent},post:{[a.authority]:200n,[a.ata]:rent+10000n}});
  const first=await inspect(f,sweep,{},floors);assert.equal(first.state[a.ata].known,'10000');
  const forwardTx=historyTransaction(f,[0,3],{slot:201,pre:{[a.authority]:200n,[a.ata]:rent+10000n},post:{[a.authority]:0n,[a.ata]:0n,[a.vault]:forward}});
  const second=await inspect(f,forwardTx,first.state,floors);assert.equal(second.state[a.vault].known,'10000');
  const payout=historyTransaction(f,[0,4],{slot:202,pre:{[a.vault]:forward},post:{[a.vault]:0n}});
  const result=await inspect(f,payout,second.state,floors);assert.equal(result.qualifications[0].qualifiedWorkerLamports,'9000');
});
test('missing movement, balance gaps and unreviewed event extensions cannot certify history',async()=>{
  const f=await fundingFixture(),a=feeHistoryAccounts(f.intent.sourceMint);
  const tx=historyTransaction(f,[0,1],{post:{[a.vault]:10001n}});
  await assert.rejects(inspect(f,tx),/FEE_HISTORY_UNMODELED_FLOW/);
  const valid=historyTransaction(f,[0,1],{post:{[a.vault]:10000n}});
  await assert.rejects(inspect(f,valid,{[a.vault]:{balance:'1',known:'0'}}),/FEE_HISTORY_DISCONTINUITY/);
  const extended=historyTransaction(f,[0,1],{post:{[a.vault]:10000n}}),event=extended.meta.innerInstructions.at(-1).instructions.at(-1);
  event.data=bs58.encode(Buffer.concat([bs58.decode(event.data),Buffer.from([0])]));
  await assert.rejects(inspect(f,extended),/UNSUPPORTED_EVENT_LAYOUT/);
});
test('a zero-fee collection does not demand a nonexistent worker receipt',async()=>{
  const f=await fundingFixture({curveFee:0n}),a=feeHistoryAccounts(f.intent.sourceMint);
  const tx=historyTransaction(f,[0,1,2],{pre:{[a.vault]:0n},post:{[a.vault]:0n}}),result=await inspect(f,tx);
  assert.deepEqual(result.qualifications,[]);assert.equal(result.state[a.vault].known,'0');
});
test('legacy curve sell fees are attributed from authenticated direct lamport credits',async()=>{
  const f=await fundingFixture(),a=feeHistoryAccounts(f.intent.sourceMint),program=pump.getPumpProgram(null),mint=key(f.intent.sourceMint);
  const ix=await pump.PUMP_SDK.getSellInstructionRaw({user:f.payer.publicKey,mint,creator:key(a.config),amount:new BN(100),solAmount:new BN(1),feeRecipient:key(f.policy.treasuryAddress),buybackFeeRecipient:key(f.policy.workerAddress),tokenProgram:spl.TOKEN_2022_PROGRAM_ID});
  const fields=program.idl.types.find(t=>t.name==='tradeEvent').type.fields;
  const event=Object.fromEntries(fields.map(({name,type})=>[name,type==='pubkey'?web3.PublicKey.default:type==='bool'?false:type==='string'?'sell':type.vec?[]:new BN(0)]));
  Object.assign(event,{mint,creator:key(a.config),user:f.payer.publicKey,creatorFee:new BN(10000),quoteMint:spl.NATIVE_MINT});
  const data=Buffer.concat([Buffer.from('e445a52e51cb9a1d','hex'),Buffer.from(program.idl.events.find(e=>e.name==='tradeEvent').discriminator),program.coder.types.encode('tradeEvent',event)]);
  const signed=new web3.VersionedTransaction(new web3.TransactionMessage({payerKey:f.payer.publicKey,recentBlockhash:blockhash,instructions:[ix]}).compileToV0Message());signed.sign([f.payer]);
  const keys=signed.message.getAccountKeys().keySegments().flat(),i=k=>keys.findIndex(p=>p.equals(key(k)));
  const tx={slot:200,version:0,transaction:{message:signed.message,signatures:[bs58.encode(signed.signatures[0])]},meta:{err:null,fee:5000,loadedAddresses:{writable:[],readonly:[]},preBalances:keys.map(()=>0),postBalances:keys.map(()=>0),
    innerInstructions:[{index:0,instructions:[{programIdIndex:i(pump.PUMP_PROGRAM_ID),accounts:[i(pump.PUMP_EVENT_AUTHORITY_PDA)],data:bs58.encode(data),stackHeight:2}]}],
    logMessages:[`Program ${pump.PUMP_PROGRAM_ID} invoke [1]`,`Program ${pump.PUMP_PROGRAM_ID} invoke [2]`,`Program ${pump.PUMP_PROGRAM_ID} success`,`Program ${pump.PUMP_PROGRAM_ID} success`]}};
  tx.meta.preBalances[i(a.curve)]=10000;tx.meta.postBalances[i(a.vault)]=10000;
  const result=await inspect(f,tx);assert.equal(result.state[a.vault].known,'10000');
  tx.meta.postBalances[i(a.vault)]=9999;await assert.rejects(inspect(f,tx),/FEE_HISTORY_UNMODELED_FLOW/);
});
