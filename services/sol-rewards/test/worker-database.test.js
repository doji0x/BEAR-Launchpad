import test,{before,after} from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import pg from 'pg';
import { cashFixture } from './cash-fixtures.js';
import { workerFixture,purchaseExecution,collectionExecution } from './worker-fixtures.js';
import { fundingFixture } from './funding-fixtures.js';
import { web3 } from './launch-fixtures.js';
import { createWorkerBuilder,workerApprovalQuery } from '../src/worker-builder.js';
import { createWorkerSigner } from '../src/worker-signer.js';
import { createWorkerDelivery } from '../src/worker-delivery.js';
import { createWorkerExpiry } from '../src/worker-expiry.js';
import { createWorkerExecutors } from '../src/worker-executors.js';
import { createRewardIndexer } from '../src/reward-indexer.js';
import { verifyAuditPage } from '../src/journal.js';
let admin,owner,indexerPool,cashPool,reserverPool,builderPool,signerPool,deliveryPool,reader,options;
before(async()=>{
  options=JSON.parse(process.env.BULLPAD_TEST_DATABASE_CONFIG);assert.equal(options.host,'127.0.0.1');admin=new pg.Pool(options);await admin.query('CREATE DATABASE bullpad_worker_execution');options={...options,database:'bullpad_worker_execution'};owner=new pg.Pool(options);
  for(const file of ['001_foundation.sql','002_launch_evidence.sql','003_mint_custody.sql','004_reward_history.sql','005_funding_qualification.sql','006_funding_reassessment.sql','007_shared_cash.sql','008_fee_attribution.sql','009_worker_execution.sql'])await owner.query(await readFile(new URL(`../migrations/${file}`,import.meta.url),'utf8'));
  for(const role of ['writer','reader','receipt_indexer','funding_reviewer','cash_reconciler','cash_reserver','fee_historian','worker_builder','worker_signer','worker_delivery'])if(!(await admin.query('SELECT 1 FROM pg_roles WHERE rolname=$1',[`sol_rewards_${role}`])).rowCount)await admin.query(`CREATE ROLE sol_rewards_${role} NOLOGIN`);
  for(const file of ['worker-grants.sql','receipt-grants.sql','funding-grants.sql','reassessment-grants.sql','cash-grants.sql','history-grants.sql','execution-grants.sql'])await owner.query(await readFile(new URL(`../migrations/${file}`,import.meta.url),'utf8'));
  [indexerPool,cashPool,reserverPool,builderPool,signerPool,deliveryPool,reader]=['receipt_indexer','cash_reconciler','cash_reserver','worker_builder','worker_signer','worker_delivery','reader'].map(role=>new pg.Pool({...options,options:`-c role=sol_rewards_${role}`}));
});
after(async()=>{await Promise.all([owner,indexerPool,cashPool,reserverPool,builderPool,signerPool,deliveryPool,reader].map(p=>p?.end()));if(admin){await admin.query('DROP DATABASE bullpad_worker_execution');await admin.end();}});
const approval=async attempt=>(await owner.query(`${workerApprovalQuery} WHERE a.attempt_id=$1`,[attempt])).rows[0];
async function fixture({purpose='child',graduated=false,legacy=false}={}) {
  const f=await cashFixture({owner,indexerPool,cashPool,reserverPool,curveFee:100000000n,policyPatch:{maximumPriceImpactBps:500}});await f.ready();
  const market=await workerFixture({baseFixture:f.sources[0],wallet:f.wallet,purpose,graduated,legacy});
  const connection={...market.connection,getTransaction:f.connection.getTransaction,getSignaturesForAddress:f.connection.getSignaturesForAddress,
    getMultipleAccountsInfoAndContext:keys=>keys.length===10?f.connection.getMultipleAccountsInfoAndContext(keys):market.connection.getMultipleAccountsInfoAndContext(keys),
    getAccountInfoAndContext:(k,o)=>k.toBase58()===f.workerAddress?f.connection.getAccountInfoAndContext(k,o):market.connection.getAccountInfoAndContext(k,o)};
  const builder=createWorkerBuilder({pool:builderPool,connection,lookupAddresses:[market.table.key.toBase58()]}),calls=[];
  const managedSigner={signMessage:async(identity,bytes)=>{calls.push({...identity,bytes:Buffer.from(bytes)});const tx=new web3.VersionedTransaction(web3.MessageV0.deserialize(bytes));tx.sign([f.wallet]);return tx.signatures[0];}};
  const signer=createWorkerSigner({pool:signerPool,connection,managedSigner,allowSigning:true}),delivery=createWorkerDelivery({pool:deliveryPool,connection,allowBroadcast:true,retrySeconds:0});
  const request=f.reservation(0,{purpose,principalLamports:purpose==='collection'?'0':'1000000',feeCeilingLamports:'10000',rentCeilingLamports:'20000000'});
  const prepare=async()=>{await f.reserver.reserve(request);await builder.prepare({attemptId:request.reservationId,reservationId:request.reservationId});return approval(request.reservationId);};
  const land=async(row,{failed=false}={})=>{
    const tx=await purchaseExecution(market,row,{failed}),savedPost=[...tx.meta.postBalances],cost=BigInt(tx.meta.preBalances[0]-tx.meta.postBalances[0]);
    f.add(tx,-cost);const workerPost=tx.meta.postBalances[0];tx.meta.postBalances=savedPost;tx.meta.postBalances[0]=workerPost;f.state.bankSlot=501;
    market.state.status={slot:501,confirmationStatus:'finalized',err:tx.meta.err};return tx;
  };
  return {...f,market,connection,builder,signer,delivery,calls,managedSigner,request,prepare,land};
}
test('concurrent signing commits one immutable message and one transaction, then delivery replays exact bytes',async()=>{
  const f=await fixture(),row=await f.prepare(),id=row.attempt_id;
  await Promise.all(Array.from({length:6},()=>f.signer.signApproved({attemptId:id})));
  assert.ok(f.calls.length>=1);assert.ok(f.calls.every(c=>c.messageHash===row.message_hash&&c.bytes.equals(f.calls[0].bytes)));
  assert.equal((await owner.query('SELECT count(*)::int n FROM sol_rewards.worker_signed_transactions WHERE attempt_id=$1',[id])).rows[0].n,1);
  const result=await f.delivery.dispatch({attemptId:id});assert.equal(result.code,'SEND_ACCEPTED');await f.delivery.dispatch({attemptId:id});
  assert.equal(f.market.state.sends.length,2);assert.ok(f.market.state.sends[0].equals(f.market.state.sends[1]));
});
test('finalized buy/burn settles actual cash once and spends source principal and operations separately',async()=>{
  const f=await fixture(),row=await f.prepare();await f.signer.signApproved({attemptId:row.attempt_id});await f.land(row);await f.finishCash();
  const saved=(await owner.query('SELECT * FROM sol_rewards.worker_settlements WHERE attempt_id=$1',[row.attempt_id])).rows[0];assert.equal(saved.outcome,'succeeded');assert.equal(saved.burned_units,row.terms.tokenUnits);
  assert.equal((await approval(row.attempt_id)).reservation_status,'settled');await f.finishCash();
  assert.equal((await owner.query('SELECT count(*)::int n FROM sol_rewards.worker_settlements WHERE attempt_id=$1',[row.attempt_id])).rows[0].n,1);
  await assert.rejects(f.reserver.reserve(f.reservation(0,{principalLamports:'74000000'})),/INSUFFICIENT_QUALIFIED_BUDGET/);
  await f.reserver.reserve(f.reservation(1,{principalLamports:'74000000'}));
  const more=f.reservation(0,{principalLamports:'1'});await f.reserver.reserve(more);const snapshot=(await owner.query('SELECT snapshot FROM sol_rewards.cash_reservations WHERE reservation_id=$1',[more.reservationId])).rows[0].snapshot;
  assert.equal(snapshot.spent.source_principal,saved.principal_lamports);assert.equal(snapshot.spent.operations,'6000');
  assert.equal((await f.delivery.reconcile({attemptId:row.attempt_id})).status,'unavailable');
});
test('failed signed transaction settles only its fee and unspent principal can be reserved again',async()=>{
  const f=await fixture(),row=await f.prepare();await f.signer.signApproved({attemptId:row.attempt_id});await f.land(row,{failed:true});await f.finishCash();
  const saved=(await owner.query('SELECT * FROM sol_rewards.worker_settlements WHERE attempt_id=$1',[row.attempt_id])).rows[0];assert.equal(saved.outcome,'failed');assert.equal(saved.principal_lamports,'0');assert.equal(saved.fee_lamports,'5000');
  await f.reserver.reserve(f.reservation(0,{principalLamports:'74000000'}));
});
test('send timeout retains reservation; later finalized execution is reconciled from its persisted signature',async()=>{
  const f=await fixture(),row=await f.prepare();await f.signer.signApproved({attemptId:row.attempt_id});
  const delivery=createWorkerDelivery({pool:deliveryPool,connection:{...f.connection,sendRawTransaction:async()=>new Promise(()=>{})},allowBroadcast:true,retrySeconds:0,sendTimeoutMs:5});
  assert.equal((await delivery.dispatch({attemptId:row.attempt_id})).code,'SEND_UNKNOWN');assert.equal((await approval(row.attempt_id)).reservation_status,'frozen');
  await f.land(row);assert.equal((await delivery.reconcile({attemptId:row.attempt_id})).code,'WAIT_CASH_HISTORY');await f.finishCash();assert.equal((await approval(row.attempt_id)).outcome,'succeeded');
});
test('expiry requires archive assurance, complete cash history, repeated absence and an expired finalized hash',async()=>{
  const f=await fixture(),row=await f.prepare();await f.signer.signApproved({attemptId:row.attempt_id});const input={attemptId:row.attempt_id};
  await assert.rejects(createWorkerExpiry({pool:cashPool,connection:f.connection}).settleExpired(input),/ARCHIVE_HISTORY_REQUIRED/);
  const expiry=createWorkerExpiry({pool:cashPool,connection:f.connection,archiveHistoryVerified:true});await assert.rejects(expiry.settleExpired(input),/WORKER_NOT_EXPIRED/);
  f.market.state.height=601;f.market.state.blockHeight=500;await assert.rejects(expiry.settleExpired(input),/WORKER_NOT_EXPIRED/);delete f.market.state.blockHeight;
  f.market.state.height=601;f.market.state.slot=650;f.state.bankSlot=650;f.market.state.status={slot:599,confirmationStatus:'confirmed',err:null};await assert.rejects(expiry.settleExpired(input),/WORKER_EXECUTION_UNRESOLVED/);
  f.market.state.status=null;assert.equal((await expiry.settleExpired(input)).status,'expired');assert.equal((await expiry.settleExpired(input)).duplicate,true);
  assert.equal((await approval(row.attempt_id)).reservation_status,'settled');await f.reserver.reserve(f.reservation(0,{principalLamports:'74000000'}));
});
test('official executor derives its immutable target and replays one cycle; collection has zero principal',async()=>{
  for(const purpose of ['official','collection']){
    const f=await fixture({purpose}),executors=createWorkerExecutors({reservations:f.reserver,builder:f.builder,signer:f.signer,delivery:f.delivery});
    const input={cycleId:f.request.reservationId,sourceMint:f.request.sourceMint,principalLamports:f.request.principalLamports,feeCeilingLamports:f.request.feeCeilingLamports,rentCeilingLamports:f.request.rentCeilingLamports};
    const execute=purpose==='official'?executors.buyAndBurnOfficial:executors.collect;const result=await execute(input);assert.equal(result.code,'SEND_ACCEPTED');await execute(input);
    const row=await approval(input.cycleId);assert.equal(row.target_mint,purpose==='official'?f.sources[0].policy.officialMint:null);assert.equal(f.calls.length,1);
  }
});
test('collection credits gross proven payout while separately charging worker fee and binds the receipt',async()=>{
  const f=await fixture({purpose:'collection'}),row=await f.prepare();await f.signer.signApproved({attemptId:row.attempt_id});
  const distribution=await fundingFixture({fixture:f.sources[0],curveFee:10000n,slot:501}),tx=await collectionExecution(f.market,row,distribution);
  const post=[...tx.meta.postBalances];f.add(tx,9000n-5000n);const workerPost=tx.meta.postBalances[0];tx.meta.postBalances=post;tx.meta.postBalances[0]=workerPost;f.state.bankSlot=501;
  await f.finishCash();const settled=(await owner.query('SELECT * FROM sol_rewards.worker_settlements WHERE attempt_id=$1',[row.attempt_id])).rows[0];assert.equal(settled.gross_credit_lamports,'9000');assert.equal(settled.fee_lamports,'5000');
  // The source history fixture normally lists only its original payout; expose
  // the new collection for the real indexer and certificate verifier.
  const source=f.sources[0],original=f.connection.getSignaturesForAddress;
  const connection={...f.connection,getSignaturesForAddress:async(k,o,c)=>{
    const page=await original(k,o,c);if(k.toBase58()===source.policy.workerAddress)return page;
    return o.before?page:[{signature:row.signature,slot:501,err:null,confirmationStatus:'finalized'},...page].slice(0,o.limit);
  }};
  const indexer=createRewardIndexer({pool:indexerPool,connection});for(let i=0;i<10;i++){const r=await indexer.step({sourceMint:source.intent.sourceMint});if(r.status==='caught_up')break;if(r.status==='waiting')throw new Error(r.code);}
  const receipt=(await owner.query('SELECT * FROM sol_rewards.receipts WHERE signature=$1',[row.signature])).rows[0];assert.ok(receipt);
  await f.credits.bindReward({receiptId:receipt.receipt_id});assert.equal((await owner.query('SELECT qualified_worker_lamports FROM sol_rewards.cash_verified_qualified WHERE receipt_id=$1',[receipt.receipt_id])).rows[0].qualified_worker_lamports,'9000');
});
test('execution roles and public views do not expose custody, signed bytes or mutable financial history',async()=>{
  const f=await fixture(),row=await f.prepare();
  await assert.rejects(builderPool.query('SELECT * FROM sol_rewards.worker_signed_transactions'),/permission denied/);
  await assert.rejects(deliveryPool.query("INSERT INTO sol_rewards.worker_signing_intents VALUES($1,$2)",[row.attempt_id,row.message_hash]),/permission denied/);
  await assert.rejects(signerPool.query('UPDATE sol_rewards.worker_approvals SET message_hash=$2 WHERE attempt_id=$1',[row.attempt_id,'0'.repeat(64)]),/permission denied/);
  await assert.rejects(reader.query('SELECT * FROM sol_rewards.worker_approvals'),/permission denied/);
  assert.equal((await reader.query('SELECT * FROM sol_rewards.public_worker_settlements LIMIT 1')).fields.some(f=>['evidence','transaction_base64','message_base64'].includes(f.name)),false);
});

function lostCommit(pool,table) {
  let fired=false;
  return {query:pool.query.bind(pool),connect:async()=>{
    const client=await pool.connect();let inserted=false;
    return {release:client.release.bind(client),query:async(sql,args)=>{
      const result=await client.query(sql,args);if(typeof sql==='string'&&sql.includes(`INSERT INTO sol_rewards.${table}(`))inserted=true;
      if(sql==='COMMIT'&&inserted&&!fired){fired=true;throw new Error('FIXTURE_COMMIT_RESPONSE_LOST');}return result;
    }};
  }};
}
for(const table of ['worker_signing_intents','worker_signed_transactions'])test(`lost ${table} COMMIT response recovers exactly the approved signing identity`,async()=>{
  const f=await fixture(),row=await f.prepare(),signer=createWorkerSigner({pool:lostCommit(signerPool,table),connection:f.connection,managedSigner:f.managedSigner,allowSigning:true});
  await assert.rejects(signer.signApproved({attemptId:row.attempt_id}),/FIXTURE_COMMIT_RESPONSE_LOST/);
  assert.equal(f.calls.length,table==='worker_signing_intents'?0:1);
  const signed=await signer.signApproved({attemptId:row.attempt_id});assert.equal(signed.messageHash,row.message_hash);assert.equal(f.calls.length,1);
});
test('lost preparation response replays the same frozen approval without a replacement blockhash',async()=>{
  const f=await fixture();await f.reserver.reserve(f.request);
  const builder=createWorkerBuilder({pool:lostCommit(builderPool,'worker_approvals'),connection:f.connection,lookupAddresses:[f.market.table.key.toBase58()]});
  const input={attemptId:f.request.reservationId,reservationId:f.request.reservationId};await assert.rejects(builder.prepare(input),/FIXTURE_COMMIT_RESPONSE_LOST/);
  const original=await approval(input.attemptId);f.market.state.height=601;
  assert.equal((await builder.prepare(input)).messageHash,original.message_hash);assert.equal((await approval(input.attemptId)).reservation_status,'frozen');
  await assert.rejects(f.signer.signApproved({attemptId:input.attemptId}),/WORKER_APPROVAL_EXPIRED/);
});
for(const table of ['worker_settlements','cash_transactions','audit_events','outbox_messages'])test(`${table} storage failure rolls back settlement, cash and reservation release together`,async()=>{
  const f=await fixture(),row=await f.prepare();await f.signer.signApproved({attemptId:row.attempt_id});await f.land(row);
  await f.observer.step({workerAddress:f.workerAddress});
  const before=(await owner.query('SELECT balance_lamports FROM sol_rewards.cash_cursors WHERE worker_address=$1',[f.workerAddress])).rows[0].balance_lamports;
  await owner.query(`CREATE FUNCTION sol_rewards.execution_fixture_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'FIXTURE_SETTLEMENT_FAILURE'; END; $$;
    CREATE TRIGGER execution_fixture_failure BEFORE INSERT ON sol_rewards.${table} FOR EACH ROW EXECUTE FUNCTION sol_rewards.execution_fixture_failure()`);
  try{await assert.rejects(f.observer.step({workerAddress:f.workerAddress}),/FIXTURE_SETTLEMENT_FAILURE/);}finally{await owner.query(`DROP TRIGGER execution_fixture_failure ON sol_rewards.${table}; DROP FUNCTION sol_rewards.execution_fixture_failure()`);}
  assert.equal((await approval(row.attempt_id)).reservation_status,'frozen');assert.equal((await owner.query('SELECT count(*)::int n FROM sol_rewards.worker_settlements WHERE attempt_id=$1',[row.attempt_id])).rows[0].n,0);
  assert.equal((await owner.query('SELECT balance_lamports FROM sol_rewards.cash_cursors WHERE worker_address=$1',[f.workerAddress])).rows[0].balance_lamports,before);
  await f.finishCash();assert.equal((await approval(row.attempt_id)).reservation_status,'settled');
});
test('new external history blocks signing and preserves a bounded failure in the audit chain',async()=>{
  const f=await fixture(),row=await f.prepare();f.addSeed();await assert.rejects(f.signer.signApproved({attemptId:row.attempt_id}),/CASH_HISTORY_STALE/);assert.equal(f.calls.length,0);
  const rows=(await owner.query('SELECT * FROM sol_rewards.audit_events WHERE aggregate_id=$1 ORDER BY sequence',[`mainnet-beta:${row.source_mint}`])).rows;await verifyAuditPage(rows);
  assert.equal(rows.at(-1).envelope.verificationReason,'CASH_HISTORY_STALE');assert.equal(rows.at(-1).envelope.stage,'sign');
});
test('retry limit and finalized status without a body never release a frozen reservation',async()=>{
  const f=await fixture(),row=await f.prepare();await f.signer.signApproved({attemptId:row.attempt_id});
  const delivery=createWorkerDelivery({pool:deliveryPool,connection:f.connection,allowBroadcast:true,retrySeconds:0,maximumAttempts:1});await delivery.dispatch({attemptId:row.attempt_id});
  assert.equal((await delivery.dispatch({attemptId:row.attempt_id})).code,'RETRY_LIMIT');
  f.market.state.status={slot:501,confirmationStatus:'finalized',err:null};f.market.state.slot=501;
  assert.equal((await delivery.reconcile({attemptId:row.attempt_id})).code,'WAIT_CASH_HISTORY');assert.equal((await approval(row.attempt_id)).reservation_status,'frozen');
});
test('an unsigned preparation can be abandoned, but the first durable signing intent permanently closes that path',async()=>{
  const f=await fixture(),row=await f.prepare(),recovery=createWorkerExpiry({pool:cashPool,connection:f.connection});
  assert.equal((await recovery.abandonUnsigned({attemptId:row.attempt_id})).status,'abandoned');
  assert.equal((await recovery.abandonUnsigned({attemptId:row.attempt_id})).duplicate,true);
  await assert.rejects(f.signer.signApproved({attemptId:row.attempt_id}),/WORKER_SIGNING_UNAVAILABLE/);assert.equal(f.calls.length,0);
  const g=await fixture(),signed=await g.prepare();await g.signer.signApproved({attemptId:signed.attempt_id});
  await assert.rejects(createWorkerExpiry({pool:cashPool,connection:g.connection}).abandonUnsigned({attemptId:signed.attempt_id}),/SIGNING_INTENT_IRREVERSIBLE/);
});
test('lost pre-send audit COMMIT response performs no broadcast and fences immediate retry',async()=>{
  const f=await fixture(),row=await f.prepare();await f.signer.signApproved({attemptId:row.attempt_id});
  let fired=false;
  const pool={query:deliveryPool.query.bind(deliveryPool),connect:async()=>{
    const c=await deliveryPool.connect();let audit=false;
    return {release:c.release.bind(c),query:async(sql,args)=>{const r=await c.query(sql,args);if(sql.startsWith('INSERT INTO sol_rewards.audit_events '))audit=true;if(sql==='COMMIT'&&audit&&!fired){fired=true;throw new Error('FIXTURE_SEND_COMMIT_LOST');}return r;}};
  }};
  const delivery=createWorkerDelivery({pool,connection:f.connection,allowBroadcast:true,retrySeconds:0});await assert.rejects(delivery.dispatch({attemptId:row.attempt_id}),/FIXTURE_SEND_COMMIT_LOST/);
  assert.equal(f.market.state.sends.length,0);assert.equal((await delivery.dispatch({attemptId:row.attempt_id})).status,'unavailable');
  await owner.query("UPDATE sol_rewards.worker_attempt_state SET lease_until=clock_timestamp()-interval '1 second' WHERE attempt_id=$1",[row.attempt_id]);
  assert.equal((await delivery.dispatch({attemptId:row.attempt_id})).code,'SEND_ACCEPTED');assert.equal(f.market.state.sends.length,1);
});
test('lost custody response can recover the original signature after expiry without enabling new signing',async()=>{
  const f=await fixture(),row=await f.prepare();let issued,signCalls=0;
  const managedSigner={signMessage:async(identity,bytes)=>{signCalls++;issued=await f.managedSigner.signMessage(identity,bytes);throw new Error('FIXTURE_CUSTODY_RESPONSE_LOST');},recoverSignature:async identity=>{assert.equal(identity.messageHash,row.message_hash);return issued;}};
  const signer=createWorkerSigner({pool:signerPool,connection:f.connection,managedSigner,allowSigning:true});
  await assert.rejects(signer.signApproved({attemptId:row.attempt_id}),/FIXTURE_CUSTODY_RESPONSE_LOST/);
  f.market.state.height=601;f.market.state.slot=650;f.state.bankSlot=650;
  const paused=createWorkerSigner({pool:signerPool,connection:f.connection,managedSigner,allowSigning:false});
  const recovered=await paused.recoverSigned({attemptId:row.attempt_id});assert.equal(recovered.messageHash,row.message_hash);assert.equal(signCalls,1);
  assert.equal((await createWorkerExpiry({pool:cashPool,connection:f.connection,archiveHistoryVerified:true}).settleExpired({attemptId:row.attempt_id})).status,'expired');
});
