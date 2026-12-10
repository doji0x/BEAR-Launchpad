import test,{ before,after } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import pg from 'pg';
import { cashFixture, transferFixture } from './cash-fixtures.js';
import { createCashIndexer } from '../src/cash-indexer.js';
import { createCashReservations } from '../src/cash-reservations.js';
import { verifyAuditPage } from '../src/journal.js';
import { createFeeHistory } from '../src/fee-history.js';
import { createHistoricalCash } from '../src/historical-cash.js';
import { historyTransaction } from './history-fixtures.js';
import { feeHistoryAccounts } from '../src/fee-history-proof.js';
import { blockhash } from './launch-fixtures.js';
let admin,owner,indexerPool,cashPool,reserverPool,historianPool,reader,options;
before(async () => {
  options=JSON.parse(process.env.BULLPAD_TEST_DATABASE_CONFIG); assert.equal(options.host,'127.0.0.1');
  admin=new pg.Pool(options); await admin.query('CREATE DATABASE bullpad_shared_cash'); options={ ...options,database: 'bullpad_shared_cash' }; owner=new pg.Pool(options);
  for (const file of ['001_foundation.sql','002_launch_evidence.sql','003_mint_custody.sql','004_reward_history.sql','005_funding_qualification.sql','006_funding_reassessment.sql','007_shared_cash.sql','008_fee_attribution.sql','009_worker_execution.sql']) await owner.query(await readFile(new URL(`../migrations/${file}`,import.meta.url),'utf8'));
  for (const role of ['sol_rewards_writer','sol_rewards_reader','sol_rewards_receipt_indexer','sol_rewards_funding_reviewer','sol_rewards_cash_reconciler','sol_rewards_cash_reserver','sol_rewards_fee_historian','sol_rewards_worker_builder','sol_rewards_worker_signer','sol_rewards_worker_delivery']) if (!(await admin.query('SELECT 1 FROM pg_roles WHERE rolname=$1',[role])).rowCount) await admin.query(`CREATE ROLE ${role} NOLOGIN`);
  for (const file of ['worker-grants.sql','receipt-grants.sql','funding-grants.sql','reassessment-grants.sql','cash-grants.sql','history-grants.sql','execution-grants.sql']) await owner.query(await readFile(new URL(`../migrations/${file}`,import.meta.url),'utf8'));
  indexerPool=new pg.Pool({ ...options,options: '-c role=sol_rewards_receipt_indexer' });
  cashPool=new pg.Pool({ ...options,options: '-c role=sol_rewards_cash_reconciler' });
  reserverPool=new pg.Pool({ ...options,options: '-c role=sol_rewards_cash_reserver' }); reader=new pg.Pool({ ...options,options: '-c role=sol_rewards_reader' });
  historianPool=new pg.Pool({...options,options:'-c role=sol_rewards_fee_historian'});
});
after(async () => { await Promise.all([owner?.end(),indexerPool?.end(),cashPool?.end(),reserverPool?.end(),historianPool?.end(),reader?.end()]); if (admin) { await admin.query('DROP DATABASE bullpad_shared_cash'); await admin.end(); } });
const fixture=options => cashFixture({ owner,indexerPool,cashPool,reserverPool,...options });
const cursor=async f => (await owner.query('SELECT * FROM sol_rewards.cash_cursors WHERE worker_address=$1',[f.workerAddress])).rows[0];
const reservations=async f => (await owner.query('SELECT * FROM sol_rewards.cash_reservations WHERE worker_address=$1',[f.workerAddress])).rows;

test('two sources share reconciled cash but cannot share purchase entitlements; unknown money remains protected',async () => {
  const f=await fixture({ donation: 50000n }); await f.ready();
  const a=f.reservation(),b=f.reservation(1);
  assert.equal((await f.reserver.reserve(a)).status,'reserved'); assert.equal((await f.reserver.reserve(b)).status,'reserved');
  await assert.rejects(f.reserver.reserve(f.reservation(0,{ principalLamports: '1' })),/INSUFFICIENT_QUALIFIED_BUDGET/);
  const rows=await reservations(f); assert.equal(rows.length,2); assert.equal(rows[0].snapshot.protectedLamports,'90000');
  const official=f.reservation(0,{ purpose: 'official',principalLamports: '1500' }); await f.reserver.reserve(official);
  const views=(await reader.query('SELECT * FROM sol_rewards.public_cash_reservations WHERE source_mint=$1',[a.sourceMint])).rows;
  assert.ok(views.every(r => r.executable===false)); assert.equal(views.find(r => r.purpose==='official').target_mint,f.sources[0].policy.officialMint);
});

test('empty-worker bootstrap rejects an already funded address and existing registration is immutable',async () => {
  const f=await fixture(); f.addSeed();
  assert.equal((await f.observer.open({ sourceMint: f.sources[0].intent.sourceMint })).status,'existing');
  const g=await fixture(); await owner.query('DELETE FROM sol_rewards.cash_cursors WHERE worker_address=$1',[g.workerAddress]);
  await assert.rejects(owner.query('DELETE FROM sol_rewards.cash_workers WHERE worker_address=$1',[g.workerAddress]),/APPEND_ONLY/);
  // The pure verifier independently rejects any attempted funded bootstrap.
  const { proveCashOpening }=await import('../src/cash-proof.js');
  await assert.rejects(proveCashOpening(f.connection,f.workerAddress),/CASH_BOOTSTRAP_REQUIRED/);
});

test('receipt bindings require cash observation and re-run the actual payout/funding proof',async () => {
  const f=await fixture(); f.addSeed(); f.addRewards(); await f.indexRewards();
  await assert.rejects(f.credits.bindReward({ receiptId: f.sources[0].receiptId }),/CASH_RECEIPT_UNOBSERVED/);
  await f.finishCash();
  const source=f.sources[0],old=source.snapshot.objects.config.adminRevoked;
  // Alter the serialized lock to make the new verifier reject a cached receipt.
  const original=source.snapshot.state[1].data; source.snapshot.state[1].data=Buffer.alloc(original.length);
  await assert.rejects(f.credits.bindReward({ receiptId: source.receiptId }));
  source.snapshot.state[1].data=original; assert.equal(old,true);
  assert.equal((await f.credits.bindReward({ receiptId: source.receiptId })).status,'bound');
  assert.equal((await f.credits.bindReward({ receiptId: source.receiptId })).status,'duplicate');
  assert.equal((await owner.query('SELECT count(*)::int AS n FROM sol_rewards.cash_receipt_bindings WHERE receipt_id=$1',[source.receiptId])).rows[0].n,1);
});

test('operating seeds require explicit verified transfers; rewards and unsolicited deposits cannot fund operations automatically',async () => {
  const f=await fixture(); f.addSeed(); f.addRewards(); await f.indexRewards(); await f.finishCash(); await f.bind();
  await assert.rejects(f.reserver.reserve(f.reservation()),/OPERATING_SEED_REQUIRED/);
  await assert.rejects(f.credits.recordOperatingSeed({ workerAddress: f.workerAddress,signature: f.sources[0].signature,requestId: crypto.randomUUID() }),/INVALID_OPERATING_SEED/);
  const request={ workerAddress: f.workerAddress,signature: f.seed.signature,requestId: crypto.randomUUID() };
  assert.equal((await f.credits.recordOperatingSeed(request)).status,'bound'); assert.equal((await f.credits.recordOperatingSeed(request)).status,'duplicate');
  await assert.rejects(f.credits.recordOperatingSeed({ ...request,requestId: crypto.randomUUID() }),/CASH_SEED_CONFLICT/);
  await f.reserver.reserve(f.reservation());
});

test('concurrent reservation requests cannot overspend a source budget or duplicate an identity',async () => {
  const f=await fixture(); await f.ready();
  const same=f.reservation(); const results=await Promise.all(Array.from({ length: 12 },() => f.reserver.reserve(same)));
  assert.equal(results.filter(r => !r.duplicate).length,1); assert.equal((await reservations(f)).length,1);
  await assert.rejects(f.reserver.reserve({ ...same,principalLamports: '1' }),/CASH_RESERVATION_CONFLICT/);
  const more=await Promise.allSettled(Array.from({ length: 12 },() => f.reserver.reserve(f.reservation(1))));
  assert.equal(more.filter(r => r.status==='fulfilled').length,1); assert.equal((await reservations(f)).length,2);
});

test('shared operation limits, cycle caps and unresolved daily exposure include all coins',async () => {
  const f=await fixture({ policyPatch: { maximumCycleSpendLamports: '60000000',maximumDailySpendLamports: '90000000' } }); await f.ready();
  await assert.rejects(f.reserver.reserve(f.reservation(0,{ rentCeilingLamports: '60000000' })),/CYCLE_SPEND_LIMIT/);
  await f.reserver.reserve(f.reservation(0,{ rentCeilingLamports: '55000000' }));
  await assert.rejects(f.reserver.reserve(f.reservation(1,{ rentCeilingLamports: '40000000' })),/INSUFFICIENT_OPERATING_RESERVE/);
  const g=await fixture({ policyPatch: { maximumCycleSpendLamports: '60000000',maximumDailySpendLamports: '70000000' } }); await g.ready();
  await g.reserver.reserve(g.reservation(0,{ rentCeilingLamports: '40000000' }));
  await assert.rejects(g.reserver.reserve(g.reservation(1,{ rentCeilingLamports: '35000000' })),/DAILY_SPEND_LIMIT/);
});

test('frozen reservations remain held across restarts and can never be cancelled through the unsigned path',async () => {
  const f=await fixture(); await f.ready(); const input=f.reservation(); await f.reserver.reserve(input);
  assert.equal((await f.reserver.freeze({ reservationId: input.reservationId })).status,'frozen');
  const restarted=createCashReservations({ pool: reserverPool,connection: f.connection });
  await assert.rejects(restarted.cancelUnsigned({ reservationId: input.reservationId }),/CASH_RESERVATION_IRREVERSIBLE/);
  await assert.rejects(reserverPool.query("UPDATE sol_rewards.cash_reservation_state SET status='cancelled' WHERE reservation_id=$1",[input.reservationId]),/CASH_STATE_TRANSITION/);
  await assert.rejects(restarted.reserve(f.reservation()),/INSUFFICIENT_QUALIFIED_BUDGET/);
  const other=f.reservation(1); await restarted.reserve(other); await restarted.cancelUnsigned({ reservationId: other.reservationId });
  assert.equal((await restarted.cancelUnsigned({ reservationId: other.reservationId })).duplicate,true);
  await restarted.reserve(f.reservation(1));
});

test('pagination persists across restarts and gaps/missing transactions never advance cash',async () => {
  const f=await fixture(); f.addSeed(); f.addRewards();
  assert.equal((await f.observer.step({ workerAddress: f.workerAddress,pageSize: 1 })).status,'page_saved'); assert.equal((await cursor(f)).balance_lamports,'0');
  const restarted=createCashIndexer({ pool: cashPool,connection: f.connection });
  for (let i=0;i<3;i++) await restarted.step({ workerAddress: f.workerAddress,pageSize: 1 });
  f.state.missing=true; assert.equal((await restarted.step({ workerAddress: f.workerAddress })).code,'FINALIZED_HISTORY_UNAVAILABLE');
  assert.equal((await cursor(f)).balance_lamports,'0'); f.state.missing=false; await f.finishCash();
  f.state.history.length=0;
  assert.equal((await restarted.step({ workerAddress: f.workerAddress })).code,'HISTORY_GAP');
});

test('same-slot pages and concurrent observers preserve each balance transition once',async () => {
  const f=await fixture(); f.sources[1].tx.slot=200; f.addSeed(); f.addRewards();
  await Promise.all(Array.from({ length: 8 },() => f.observer.step({ workerAddress: f.workerAddress,pageSize: 1 })));
  await f.finishCash(1);
  const rows=(await owner.query('SELECT * FROM sol_rewards.cash_transactions WHERE worker_address=$1',[f.workerAddress])).rows;
  assert.equal(rows.length,3); assert.equal((await cursor(f)).balance_lamports,'100018000');
});
test('cash replay uses finalized block order when same-slot signature pages are ambiguous',async()=>{
  const f=await fixture();f.sources[1].tx.slot=200;f.addSeed();f.addRewards();
  [f.state.history[0],f.state.history[1]]=[f.state.history[1],f.state.history[0]];
  await f.finishCash(1);assert.equal((await cursor(f)).balance_lamports,'100018000');
});

test('stale balances, unseen signatures and changed locks prevent a new reservation',async () => {
  const f=await fixture(); await f.ready(); f.state.balance+=1n;
  await assert.rejects(f.reserver.reserve(f.reservation()),/CASH_BALANCE_MISMATCH/); f.state.balance-=1n;
  const deposit=transferFixture({ workerAddress: f.workerAddress,amount: 1n,slot: 250 }); f.add(deposit,1n);
  await assert.rejects(f.reserver.reserve(f.reservation()),/CASH_HISTORY_STALE/);
  await f.finishCash(); f.sources[0].snapshot.accounts[1].data[63]^=1;
  await assert.rejects(f.reserver.reserve(f.reservation()),/PROGRAM_DEPLOYMENT_CHANGED/);
});

test('debits and worker-signed transactions cannot be concealed by deposits or failed status',async () => {
  for (const failed of [false,true]) {
    const f=await fixture(); f.addSeed(); await f.finishCash();
    const tx=transferFixture({ workerAddress: f.workerAddress,amount: 1n,slot: 250,payer: f.wallet,to: f.sources[0].intent.walletAddress });
    if (failed) tx.meta.err={ InstructionError: [0,'Custom'] };
    f.add(tx,0n);
    await f.observer.step({ workerAddress: f.workerAddress });
    assert.equal((await f.observer.step({ workerAddress: f.workerAddress })).code,'UNRECONCILED_WORKER_SIGNATURE');
    assert.equal((await cursor(f)).checkpoint_signature,f.seed.signature);
  }
});

test('balance discontinuity and unsafe RPC integers keep history unresolved',async () => {
  const f=await fixture(); f.addSeed(); f.addRewards();
  const tx=f.sources[0].tx,keys=tx.transaction.message.getAccountKeys({ accountKeysFromLookups: tx.meta.loadedAddresses }),index=keys.keySegments().flat().findIndex(k => k.toBase58()===f.workerAddress);
  tx.meta.preBalances[index]++;
  await f.observer.step({ workerAddress: f.workerAddress }); await f.observer.step({ workerAddress: f.workerAddress }); await f.observer.step({ workerAddress: f.workerAddress });
  assert.equal((await f.observer.step({ workerAddress: f.workerAddress })).code,'CASH_HISTORY_DISCONTINUITY');
  tx.meta.preBalances[index]=Number.MAX_SAFE_INTEGER+1;
  assert.equal((await f.observer.step({ workerAddress: f.workerAddress })).code,'UNSAFE_CASH_BALANCE');
});

for (const table of ['cash_reservations','cash_reservation_state','audit_events','outbox_messages']) test(`${table} failure rolls back a reservation and its budget use`,async () => {
  const f=await fixture(); await f.ready();
  await owner.query(`CREATE FUNCTION sol_rewards.cash_fixture_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'FIXTURE_CASH_FAILURE'; END; $$;
    CREATE TRIGGER cash_fixture_failure BEFORE INSERT ON sol_rewards.${table} FOR EACH ROW EXECUTE FUNCTION sol_rewards.cash_fixture_failure()`);
  try { await assert.rejects(f.reserver.reserve(f.reservation()),/FIXTURE_CASH_FAILURE/); }
  finally { await owner.query(`DROP TRIGGER cash_fixture_failure ON sol_rewards.${table}; DROP FUNCTION sol_rewards.cash_fixture_failure()`); }
  assert.equal((await reservations(f)).length,0); await f.reserver.reserve(f.reservation());
});

test('lost reservation COMMIT response replays the original identity without consuming a second budget',async () => {
  const f=await fixture(); await f.ready(); let inserted=false,fired=false;
  const pool={ query: reserverPool.query.bind(reserverPool),connect: async () => {
    const client=await reserverPool.connect(); return { release: client.release.bind(client),query: async (sql,args) => {
      const result=await client.query(sql,args); if (sql.startsWith('INSERT INTO sol_rewards.cash_reservations')) inserted=true;
      if (sql==='COMMIT' && inserted && !fired) { fired=true; throw new Error('FIXTURE_CASH_COMMIT_LOST'); } return result;
    } };
  } };
  const input=f.reservation(); await assert.rejects(createCashReservations({ pool,connection: f.connection }).reserve(input),/FIXTURE_CASH_COMMIT_LOST/);
  assert.equal((await f.reserver.reserve(input)).duplicate,true); assert.equal((await reservations(f)).length,1);
});

test('cash roles cannot access custody or edit immutable histories; public projections contain no private snapshots',async () => {
  const f=await fixture(); await f.ready(); await f.reserver.reserve(f.reservation());
  for (const pool of [cashPool,reserverPool]) for (const table of ['mint_inventory','launch_approvals','launch_signed_transactions']) await assert.rejects(pool.query(`SELECT * FROM sol_rewards.${table}`),/permission denied/);
  await assert.rejects(reserverPool.query('UPDATE sol_rewards.receipts SET amount_lamports=0'),/permission denied/);
  await assert.rejects(cashPool.query('UPDATE sol_rewards.cash_transactions SET credit_lamports=0'),/APPEND_ONLY/);
  await assert.rejects(reader.query('SELECT * FROM sol_rewards.cash_transactions'),/permission denied/);
  const rows=(await owner.query('SELECT * FROM sol_rewards.audit_events WHERE aggregate_id=$1 ORDER BY sequence',[`mainnet-beta:${f.sources[0].intent.sourceMint}`])).rows;
  await verifyAuditPage(rows); assert.ok(rows.some(r => r.envelope.eventType==='cash.reserved'));
});

for (const table of ['cash_transactions','audit_events','outbox_messages']) test(`${table} failure cannot advance wallet history without its evidence`,async () => {
  const f=await fixture(); f.addSeed(); await f.observer.step({ workerAddress: f.workerAddress }); await f.observer.step({ workerAddress: f.workerAddress });
  const before=await cursor(f);
  await owner.query(`CREATE FUNCTION sol_rewards.cash_fixture_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'FIXTURE_CASH_HISTORY_FAILURE'; END; $$;
    CREATE TRIGGER cash_fixture_failure BEFORE INSERT ON sol_rewards.${table} FOR EACH ROW EXECUTE FUNCTION sol_rewards.cash_fixture_failure()`);
  try { await assert.rejects(f.observer.step({ workerAddress: f.workerAddress }),/FIXTURE_CASH_HISTORY_FAILURE/); }
  finally { await owner.query(`DROP TRIGGER cash_fixture_failure ON sol_rewards.${table}; DROP FUNCTION sol_rewards.cash_fixture_failure()`); }
  assert.deepEqual(await cursor(f),before); await f.finishCash(); assert.equal((await cursor(f)).balance_lamports,'100000000');
});

test('an unrelated wallet deposit is preserved as protected cash and does not increase buy budgets',async () => {
  const f=await fixture(); await f.ready(); const extra=transferFixture({ workerAddress: f.workerAddress,slot: 250,amount: 1000000n }); f.add(extra,1000000n);
  await f.finishCash(); const r=f.reservation(); await f.reserver.reserve(r);
  assert.equal((await reservations(f))[0].snapshot.protectedLamports,'1000000');
  await assert.rejects(f.reserver.reserve(f.reservation(0,{ purpose: 'official',principalLamports: '1501' })),/INSUFFICIENT_QUALIFIED_BUDGET/);
});

test('reverification refuses changed historical funding before binding it to spend reservations',async () => {
  const f=await fixture(); f.addSeed(); f.addRewards(); await f.indexRewards(); await f.finishCash();
  const source=f.sources[0],event=source.tx.meta.innerInstructions[0].instructions[0];
  // Corrupt only the historical sweep origin. The original payout is still
  // recorded, but its positive certificate may no longer be used for a binding.
  const bs58=(await import('bs58')).default,bytes=Buffer.from(bs58.decode(event.data)); bytes[bytes.length-1]=0; event.data=bs58.encode(bytes);
  await assert.rejects(f.credits.bindReward({ receiptId: source.receiptId }),/CASH_FUNDING_CHANGED/);
});

test('100 source coins reserve concurrently against one worker without sharing principal budgets',async () => {
  const f=await fixture({ count: 100 }); await f.ready();
  for (let offset=0;offset<100;offset+=8) await Promise.all(f.sources.slice(offset,offset+8).map((_,i) => f.reserver.reserve(f.reservation(offset+i,{ rentCeilingLamports: '0' }))));
  const rows=await reservations(f); assert.equal(rows.length,100); assert.equal(new Set(rows.map(r => r.source_mint)).size,100);
  assert.equal(rows.reduce((sum,r) => sum+BigInt(r.principal_lamports),0n),740000n);
  assert.equal((await cursor(f)).balance_lamports,'100900000');
});

test('out-of-order cash binding cannot borrow rounding carry from an unbound receipt',async () => {
  const f=await fixture({ count: 1,curveFee: 10n }); f.addSeed(); f.addRewards();
  const extra=await f.addReward(0,{ curveFee: 10n }); await f.indexRewards(); await f.finishCash();
  await f.credits.recordOperatingSeed({ workerAddress: f.workerAddress,signature: f.seed.signature,requestId: crypto.randomUUID() });
  const receiptId=(await owner.query('SELECT receipt_id FROM sol_rewards.receipts WHERE signature=$1',[extra.signature])).rows[0].receipt_id;
  const delta=(await owner.query("SELECT amount_lamports FROM sol_rewards.qualified_ledger_entries WHERE receipt_id=$1 AND purpose='official'",[receiptId])).rows[0];
  assert.equal(delta.amount_lamports,'2'); // Includes carry from the earlier 9-lamport receipt.
  await f.credits.bindReward({ receiptId });
  await assert.rejects(f.reserver.reserve(f.reservation(0,{ purpose: 'official',principalLamports: '2' })),/INSUFFICIENT_QUALIFIED_BUDGET/);
  await f.reserver.reserve(f.reservation(0,{ purpose: 'official',principalLamports: '1' }));
  assert.equal((await reservations(f))[0].snapshot.protectedLamports,'10');
  await f.credits.bindReward({ receiptId: f.sources[0].receiptId });
  await f.reserver.reserve(f.reservation(0,{ purpose: 'official',principalLamports: '2' }));
  assert.equal((await reservations(f)).reduce((sum,r) => sum+BigInt(r.principal_lamports),0n),3n);
});

test('an unqualified payout stays protected until an independently verified positive certificate exists',async () => {
  const f=await fixture({ count: 1,curveFee: 0n,donation: 10000n }); f.addSeed(); f.addRewards(); await f.indexRewards(); await f.finishCash();
  await f.credits.recordOperatingSeed({ workerAddress: f.workerAddress,signature: f.seed.signature,requestId: crypto.randomUUID() });
  await assert.rejects(f.credits.bindReward({ receiptId: f.sources[0].receiptId }),/CASH_FUNDING_UNQUALIFIED/);
  await assert.rejects(f.reserver.reserve(f.reservation(0,{ principalLamports: '1' })),/INSUFFICIENT_QUALIFIED_BUDGET/);
  await f.reserver.reserve(f.reservation(0,{ purpose: 'collection',principalLamports: '0' }));
  assert.equal((await reservations(f))[0].snapshot.protectedLamports,'9000');
});

test('reservation denials retain a bounded reason and roll back every budget change',async () => {
  const f=await fixture(); await f.ready(); const request=f.reservation(0,{ principalLamports: '7401' });
  await assert.rejects(f.reserver.reserve(request),/INSUFFICIENT_QUALIFIED_BUDGET/);
  assert.equal((await reservations(f)).length,0);
  const rows=(await owner.query("SELECT * FROM sol_rewards.audit_events WHERE aggregate_id=$1 ORDER BY sequence",[`mainnet-beta:${request.sourceMint}`])).rows;
  await verifyAuditPage(rows); const event=rows.at(-1).envelope;
  assert.equal(event.eventType,'cash.reservation_rejected'); assert.equal(event.reservationId,request.reservationId);
  assert.equal(event.verificationReason,'INSUFFICIENT_QUALIFIED_BUDGET'); assert.equal(event.retryClass,'review_state');
});

function historyRpc(f) {
  f.connection.getSlot=async()=>f.state.bankSlot;
  f.connection.getMinimumBalanceForRentExemption=async()=>0;
  f.connection.getBlock=async slot=>({blockhash,signatures:[...f.state.transactions.values()].filter(t=>t.slot===slot).map(t=>t.transaction.signatures[0])});
  f.connection.getSignaturesForAddress=async(address,options)=>{
    const list=[...f.state.transactions.values()].filter(tx=>tx.transaction.message.getAccountKeys({accountKeysFromLookups:tx.meta.loadedAddresses}).keySegments().flat().some(k=>k.equals(address)))
      .sort((a,b)=>b.slot-a.slot).map(tx=>({signature:tx.transaction.signatures[0],slot:tx.slot,err:tx.meta.err,confirmationStatus:'finalized'}));
    const source=f.sources.find(s=>s.launchSignature===options.before);
    if(source)return [];
    // The existing reward indexer requires its verified launch checkpoint.
    const found=f.sources.find(s=>feeHistoryAccounts(s.intent.sourceMint).config===address.toBase58());
    if(found)list.push({signature:found.launchSignature,slot:100,err:null,confirmationStatus:'finalized'});
    const start=options.before?list.findIndex(i=>i.signature===options.before)+1:0;return list.slice(start,start+options.limit);
  };
  return createFeeHistory({pool:historianPool,connection:f.connection});
}
async function finishHistory(history,sourceMint,pageSize=100) {
  for(let i=0;i<100;i++){const r=await history.step({sourceMint,pageSize});if(r.status==='caught_up')return;if(r.status==='waiting')throw new Error(r.code);}
  throw new Error('FIXTURE_HISTORY_STALLED');
}
test('historical certification and cash binding cannot duplicate an existing atomic certificate',async()=>{
  const f=await fixture({count:1});await f.ready();const history=historyRpc(f),sourceMint=f.sources[0].intent.sourceMint;
  await history.open({sourceMint});await finishHistory(history,sourceMint,1);
  const cash=createHistoricalCash({pool:cashPool,connection:f.connection});
  assert.equal((await cash.bind({receiptId:f.sources[0].receiptId})).status,'bound');
  assert.equal((await cash.bind({receiptId:f.sources[0].receiptId})).status,'duplicate');
  const verified=(await owner.query('SELECT * FROM sol_rewards.cash_verified_qualified WHERE source_mint=$1',[sourceMint])).rows;
  assert.equal(verified.length,1);assert.equal(verified[0].qualified_worker_lamports,'9000');
  await assert.rejects(f.reserver.reserve(f.reservation(0,{principalLamports:'7401'})),/INSUFFICIENT_QUALIFIED_BUDGET/);
});
test('a prior standalone sweep qualifies its later held payout through durable historical evidence',async()=>{
  const f=await fixture({count:1}),source=f.sources[0],a=feeHistoryAccounts(source.intent.sourceMint);
  const sweep=historyTransaction(source,[0,1],{post:{[a.vault]:10000n}});
  const payout=historyTransaction(source,[0,2],{slot:201,pre:{[a.vault]:10000n},post:{[a.vault]:0n}});
  f.addSeed();f.state.transactions.set(sweep.transaction.signatures[0],sweep);f.add(payout,9000n);source.tx=payout;source.signature=payout.transaction.signatures[0];
  payout.meta.postBalances[payout.transaction.message.getAccountKeys().keySegments().flat().findIndex(k=>k.toBase58()===a.vault)]=0;
  const history=historyRpc(f);await f.indexRewards();await f.finishCash();
  await f.credits.recordOperatingSeed({workerAddress:f.workerAddress,signature:f.seed.signature,requestId:crypto.randomUUID()});
  await assert.rejects(f.credits.bindReward({receiptId:source.receiptId}),/CASH_FUNDING_UNQUALIFIED/);
  await history.open({sourceMint:source.intent.sourceMint});await finishHistory(history,source.intent.sourceMint,1);
  await createHistoricalCash({pool:cashPool,connection:f.connection}).bind({receiptId:source.receiptId});
  assert.equal((await f.reserver.reserve(f.reservation())).status,'reserved');
  const status=(await reader.query('SELECT * FROM sol_rewards.public_historical_funding WHERE source_mint=$1',[source.intent.sourceMint])).rows[0];
  assert.equal(status.qualified_worker_lamports,'9000');assert.equal(status.held_worker_lamports,'0');
});
test('historical workers resume paginated scans, fence concurrent writers and stop on missing block order',async()=>{
  const f=await fixture({count:1});await f.ready();const history=historyRpc(f),sourceMint=f.sources[0].intent.sourceMint;
  await history.open({sourceMint});await Promise.all(Array.from({length:5},()=>history.step({sourceMint,pageSize:1})));
  const restarted=createFeeHistory({pool:historianPool,connection:f.connection});
  f.connection.getBlock=async()=>null;
  let result;for(let i=0;i<10;i++){result=await restarted.step({sourceMint,pageSize:1});if(result.status==='waiting')break;}
  assert.equal(result.code,'FEE_BLOCK_ORDER_REQUIRED');
  assert.equal((await owner.query('SELECT count(*)::int AS n FROM sol_rewards.fee_history_steps WHERE source_mint=$1',[sourceMint])).rows[0].n,0);
  historyRpc(f);await finishHistory(restarted,sourceMint,1);
  await assert.rejects(historianPool.query('SELECT * FROM sol_rewards.mint_inventory'),/permission denied/);
  await assert.rejects(historianPool.query('UPDATE sol_rewards.cash_cursors SET revision=0'),/permission denied/);
});
test('historical scans use one finalized watermark across all three address streams',async()=>{
  const f=await fixture({count:1});await f.ready();const history=historyRpc(f),sourceMint=f.sources[0].intent.sourceMint;
  await history.open({sourceMint});
  const later=await f.addReward(0,{curveFee:5000n});later.tx.slot=501;f.state.bankSlot=501;
  await f.indexRewards();await finishHistory(history,sourceMint,1);
  assert.equal((await owner.query('SELECT count(*)::int n FROM sol_rewards.fee_history_steps WHERE source_mint=$1 AND signature=$2',[sourceMint,later.signature])).rows[0].n,0);
  await finishHistory(history,sourceMint,1);
  assert.equal((await owner.query('SELECT count(*)::int n FROM sol_rewards.fee_history_steps WHERE source_mint=$1 AND signature=$2',[sourceMint,later.signature])).rows[0].n,1);
});
