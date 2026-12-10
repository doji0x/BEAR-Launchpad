import { ComputeBudgetProgram,MessageV0,PublicKey,TransactionMessage,VersionedTransaction } from '@solana/web3.js';
import { NATIVE_MINT,TOKEN_PROGRAM_ID } from '@solana/spl-token';
import { atomic,canonicalJson,exactKeys,MAX_U64,requireValue,sha256,uuid } from '../../../base44/shared/solRewards/primitives.js';
import { validateLaunchIntent } from '../../../base44/shared/solRewards/launchIntent.js';
import { pump } from './pump-adapter.js';
import { MAINNET_GENESIS,MAX_TRANSACTION_BYTES,readVerifiedLookupTables } from './launch.js';
import { serializeLookupTables } from './launch-registry.js';
import { readLockedAccounts } from './lock-proof.js';
import { readWorkerMarket,quoteWorkerPurchase,workerPurchaseInstructions } from './worker-market.js';
import { cashSource,cashAudit,lockCash } from './cash-common.js';
import { boundedCashRpc } from './cash-rpc.js';
import { transaction } from './database.js';
import { auditWorkerOperation } from './worker-audit.js';

export const workerApprovalQuery=`SELECT a.*,r.purpose,r.target_mint,r.principal_lamports,r.fee_ceiling_lamports,r.rent_ceiling_lamports,
  s.status AS reservation_status,t.outcome FROM sol_rewards.worker_approvals a JOIN sol_rewards.cash_reservations r USING(reservation_id)
  JOIN sol_rewards.cash_reservation_state s USING(reservation_id) JOIN sol_rewards.worker_attempt_state t USING(attempt_id)`;
const compile=(worker,instructions,blockhash,tables)=>new VersionedTransaction(new TransactionMessage({payerKey:new PublicKey(worker),instructions,recentBlockhash:blockhash}).compileToV0Message(tables));
export function approvedWorkerTransaction(row) { return new VersionedTransaction(MessageV0.deserialize(Buffer.from(row.message_base64,'base64'))); }
export async function validateWorkerApproval(row,source) {
  await validateLaunchIntent(source.intent,source.manifest);
  requireValue(row.policy_hash===source.policy_hash&&row.worker_address===source.manifest.workerAddress&&row.source_mint===source.intent.sourceMint&&
    row.target_mint===(row.purpose==='official'?source.manifest.officialMint:row.purpose==='child'?row.source_mint:null),'WORKER_APPROVAL_IDENTITY');
  const t=row.terms;
  exactKeys(t,['schemaVersion','reservationId','workerAddress','sourceMint','purpose','targetMint','principalLamports','feeCeilingLamports','rentCeilingLamports','computeUnits','priorityMicroLamports',
    ...(row.purpose==='collection'?['graduated']:['tokenUnits','expectedPrincipalLamports','maxQuoteLamports','tokenProgram','decimals','venue','buybackRecipient','feeRecipient','createBaseAta'])]);
  requireValue(await sha256(row.message_base64)===row.message_hash&&await sha256(canonicalJson(t))===row.terms_hash&&
    t.schemaVersion===1&&t.reservationId===row.reservation_id&&t.sourceMint===row.source_mint&&t.workerAddress===row.worker_address&&t.purpose===row.purpose&&
    t.targetMint===row.target_mint&&t.principalLamports===row.principal_lamports&&t.feeCeilingLamports===row.fee_ceiling_lamports&&t.rentCeilingLamports===row.rent_ceiling_lamports,'WORKER_APPROVAL_CORRUPTED');
  requireValue(Number.isSafeInteger(t.computeUnits)&&t.computeUnits>0&&t.computeUnits<=1400000&&
    (BigInt(t.computeUnits)*atomic(t.priorityMicroLamports,{max:MAX_U64})+999999n)/1000000n<=BigInt(source.manifest.maximumPriorityFeeLamports),'PRIORITY_FEE_LIMIT');
  if(row.purpose!=='collection')requireValue(atomic(t.tokenUnits,{positive:true,max:MAX_U64})>0n&&atomic(t.maxQuoteLamports,{positive:true,max:MAX_U64})<=BigInt(row.principal_lamports),'SETTLEMENT_PRINCIPAL_LIMIT');
  const tx=approvedWorkerTransaction(row),h=tx.message.header;
  requireValue(tx.version===0&&tx.serialize().length<=MAX_TRANSACTION_BYTES&&h.numRequiredSignatures===1&&h.numReadonlySignedAccounts===0&&
    tx.message.staticAccountKeys[0].toBase58()===row.worker_address,'INVALID_WORKER_SIGNERS');
  return tx;
}
async function instructions(connection,source,terms,minimumSlot) {
  const policy=source.manifest;
  const locked=await readLockedAccounts(connection,{intent:source.intent,policy,programPins:source.program_pins,minimumSlot,allowZeroSupply:true});
  const result=[ComputeBudgetProgram.setComputeUnitLimit({units:terms.computeUnits}),ComputeBudgetProgram.setComputeUnitPrice({microLamports:BigInt(terms.priorityMicroLamports)})];
  let market=null;
  if(terms.purpose==='collection') {
    requireValue(terms.graduated===Boolean(locked.pool),'MARKET_IDENTITY_CHANGED');
    const mint=new PublicKey(source.source_mint),payer=new PublicKey(policy.workerAddress),sharingConfigAddress=pump.feeSharingConfigPda(mint);
    const common={payer,mint,quoteMint:NATIVE_MINT,quoteTokenProgram:TOKEN_PROGRAM_ID};
    result.push(await pump.PUMP_SDK.sweepCreatorFeeInstruction({...common,creator:sharingConfigAddress}));
    if(locked.pool) result.push(await pump.PUMP_SDK.sweepPoolCreatorFeeInstruction({...common,coinCreator:locked.pool.coinCreator}),await pump.PUMP_SDK.transferCreatorFeesToPumpV2(common));
    result.push(await pump.PUMP_SDK.distributeCreatorFees({mint,sharingConfig:locked.config,sharingConfigAddress}));
  } else {
    market=await readWorkerMarket(connection,{targetMint:terms.targetMint,workerAddress:policy.workerAddress,programPins:source.program_pins,minimumSlot:Number(locked.proof.observedSlot)});
    const quote=quoteWorkerPurchase(market,policy,terms.principalLamports,terms.tokenUnits);
    requireValue(BigInt(quote.expectedPrincipalLamports)<=BigInt(terms.maxQuoteLamports),'QUOTE_LIMIT_CHANGED');
    result.push(...await workerPurchaseInstructions(market,terms));
  }
  return {instructions:result,slot:Math.max(Number(locked.proof.observedSlot),market?.slot??0),locked,market};
}
async function checkCostsAndSimulation(connection,tx,terms,slot,sigVerify=false) {
  const fee=await connection.getFeeForMessage(tx.message,{commitment:'finalized',minContextSlot:slot});
  requireValue(Number.isSafeInteger(fee.context?.slot)&&fee.context.slot>=slot&&Number.isSafeInteger(fee.value)&&fee.value>0&&BigInt(fee.value)<=BigInt(terms.feeCeilingLamports),'TRANSACTION_FEE_LIMIT');
  const simulation=await connection.simulateTransaction(tx,{commitment:'finalized',minContextSlot:fee.context.slot,sigVerify,replaceRecentBlockhash:false});
  requireValue(Number.isSafeInteger(simulation.context?.slot)&&simulation.context.slot>=fee.context.slot&&simulation.value?.err===null&&Number.isSafeInteger(simulation.value.unitsConsumed)&&simulation.value.unitsConsumed>0&&simulation.value.unitsConsumed<=terms.computeUnits,'WORKER_SIMULATION_FAILED');
  return {slot:simulation.context.slot,hash:await sha256(canonicalJson({message:Buffer.from(tx.message.serialize()).toString('base64'),slot:simulation.context.slot,units:simulation.value.unitsConsumed,fee:fee.value}))};
}
export async function checkWorkerFresh(connection,row,source,{signedTransaction}={}) {
  const tx=await validateWorkerApproval(row,source),terms=row.terms;
  requireValue(await connection.getGenesisHash()===MAINNET_GENESIS,'WRONG_CLUSTER');
  const height=await connection.getBlockHeight('finalized');
  requireValue(Number.isSafeInteger(height)&&height>=0&&BigInt(height)<=BigInt(row.last_valid_block_height),'WORKER_APPROVAL_EXPIRED');
  const fresh=await instructions(connection,source,terms,Number(row.prepared_slot));
  const tables=await readVerifiedLookupTables(connection,row.lookup_tables.map(t=>t.address),fresh.slot);
  requireValue(canonicalJson(serializeLookupTables(tables))===canonicalJson(row.lookup_tables),'LOOKUP_SNAPSHOT_CHANGED');
  const expected=compile(row.worker_address,fresh.instructions,tx.message.recentBlockhash,tables);
  requireValue(Buffer.from(expected.message.serialize()).toString('base64')===row.message_base64,'UNAPPROVED_WORKER_MESSAGE');
  const lifetime=await connection.isBlockhashValid(tx.message.recentBlockhash,{commitment:'finalized',minContextSlot:fresh.slot});
  requireValue(Number.isSafeInteger(lifetime?.context?.slot)&&lifetime.context.slot>=fresh.slot&&lifetime.value===true,'BLOCKHASH_UNUSABLE');
  return checkCostsAndSimulation(connection,signedTransaction??tx,terms,lifetime.context.slot,Boolean(signedTransaction));
}
export async function prepareWorkerTransaction({connection,source,reservation,lookupAddresses=[],computeUnits=600000,priorityMicroLamports='0'}) {
  requireValue(await connection.getGenesisHash()===MAINNET_GENESIS,'WRONG_CLUSTER');
  requireValue(Number.isSafeInteger(computeUnits)&&computeUnits>0&&computeUnits<=1400000,'INVALID_COMPUTE_LIMIT');
  const priority=atomic(priorityMicroLamports),policy=source.manifest;
  requireValue((BigInt(computeUnits)*priority+999999n)/1000000n<=BigInt(policy.maximumPriorityFeeLamports),'PRIORITY_FEE_LIMIT');
  const latest=await connection.getLatestBlockhashAndContext('finalized');
  requireValue(Number.isSafeInteger(latest.context?.slot)&&latest.context.slot>0&&Number.isSafeInteger(latest.value?.lastValidBlockHeight)&&latest.value.lastValidBlockHeight>0,'INVALID_BLOCKHASH_CONTEXT');
  const terms={schemaVersion:1,reservationId:reservation.reservation_id,workerAddress:reservation.worker_address,sourceMint:reservation.source_mint,purpose:reservation.purpose,
    targetMint:reservation.target_mint,principalLamports:reservation.principal_lamports,feeCeilingLamports:reservation.fee_ceiling_lamports,rentCeilingLamports:reservation.rent_ceiling_lamports,computeUnits,priorityMicroLamports};
  const locked=await readLockedAccounts(connection,{intent:source.intent,policy,programPins:source.program_pins,minimumSlot:latest.context.slot,allowZeroSupply:true});
  let rentSizes;
  if(terms.purpose==='collection') { terms.graduated=Boolean(locked.pool);rentSizes=[300,300,300,300]; }
  else {
    const m=await readWorkerMarket(connection,{targetMint:terms.targetMint,workerAddress:terms.workerAddress,programPins:source.program_pins,minimumSlot:Number(locked.proof.observedSlot)});
    Object.assign(terms,quoteWorkerPurchase(m,policy,terms.principalLamports),{tokenProgram:m.program.toBase58(),decimals:m.mintState.decimals,venue:m.pool?'pool':'curve',
      buybackRecipient:m.buyback.toBase58(),feeRecipient:m.feeRecipient?.toBase58()??null,createBaseAta:!m.baseInfo});
    // Peak funding includes temporary WSOL rent, even though closure refunds it.
    rentSizes=[256,...(!m.baseInfo?[512]:[]),...(m.pool?[165,300]:[])];
  }
  let rent=0n;for(const bytes of rentSizes){const n=await connection.getMinimumBalanceForRentExemption(bytes,'finalized');requireValue(Number.isSafeInteger(n)&&n>=0,'INVALID_RENT_QUOTE');rent+=BigInt(n);}
  requireValue(rent<=BigInt(terms.rentCeilingLamports),'TRANSACTION_RENT_LIMIT');
  const built=await instructions(connection,source,terms,latest.context.slot),tables=await readVerifiedLookupTables(connection,lookupAddresses,built.slot);
  const tx=compile(terms.workerAddress,built.instructions,latest.value.blockhash,tables);
  let size;try{size=tx.serialize().length;}catch{size=Infinity;}requireValue(size<=MAX_TRANSACTION_BYTES,'WORKER_LOOKUP_TABLE_REQUIRED');
  const simulation=await checkCostsAndSimulation(connection,tx,terms,built.slot);
  return {terms,termsHash:await sha256(canonicalJson(terms)),transaction:tx,messageBase64:Buffer.from(tx.message.serialize()).toString('base64'),
    lookupTables:serializeLookupTables(tables),preparedSlot:String(simulation.slot),simulationHash:simulation.hash,lastValidBlockHeight:String(latest.value.lastValidBlockHeight)};
}
export function createWorkerBuilder({pool,connection,lookupAddresses=[],computeUnits=600000,priorityMicroLamports='0'}) {
  connection=boundedCashRpc(connection);
  return {prepare:auditWorkerOperation(pool,'prepare',async({attemptId,reservationId,correlationId=crypto.randomUUID()})=>{
    uuid(attemptId);uuid(reservationId);uuid(correlationId);
    const {rows:[prior]}=await pool.query(`${workerApprovalQuery} WHERE a.attempt_id=$1`,[attemptId]);
    if(prior){requireValue(prior.reservation_id===reservationId,'WORKER_ATTEMPT_CONFLICT');return {attemptId,messageHash:prior.message_hash,duplicate:true};}
    const {rows:[r]}=await pool.query(`SELECT r.*,s.status FROM sol_rewards.cash_reservations r JOIN sol_rewards.cash_reservation_state s USING(reservation_id) WHERE reservation_id=$1`,[reservationId]);
    requireValue(r?.status==='reserved','CASH_RESERVATION_REQUIRED');const source=await cashSource(pool,r.source_mint);
    const prepared=await prepareWorkerTransaction({connection,source,reservation:r,lookupAddresses,computeUnits,priorityMicroLamports}),messageHash=await sha256(prepared.messageBase64);
    return transaction(pool,async client=>{
      await lockCash(client,r.worker_address);
      const {rows:[existing]}=await client.query('SELECT * FROM sol_rewards.worker_approvals WHERE attempt_id=$1 OR reservation_id=$2',[attemptId,reservationId]);
      if(existing){requireValue(existing.attempt_id===attemptId&&existing.reservation_id===reservationId,'WORKER_ATTEMPT_CONFLICT');return {attemptId,messageHash:existing.message_hash,duplicate:true};}
      const changed=await client.query("UPDATE sol_rewards.cash_reservation_state SET status='frozen' WHERE reservation_id=$1 AND status='reserved' RETURNING reservation_id",[reservationId]);requireValue(changed.rowCount===1,'CASH_RESERVATION_IRREVERSIBLE');
      await client.query(`INSERT INTO sol_rewards.worker_approvals(attempt_id,reservation_id,worker_address,source_mint,policy_hash,message_base64,message_hash,terms,terms_hash,lookup_tables,last_valid_block_height,prepared_slot,simulation_hash)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,[attemptId,reservationId,r.worker_address,r.source_mint,r.policy_hash,prepared.messageBase64,messageHash,prepared.terms,prepared.termsHash,JSON.stringify(prepared.lookupTables),prepared.lastValidBlockHeight,prepared.preparedSlot,prepared.simulationHash]);
      await client.query('INSERT INTO sol_rewards.worker_attempt_state(attempt_id) VALUES($1)',[attemptId]);
      await cashAudit(client,r,'worker.prepared',{attemptId,reservationId,messageHash,evidenceHash:prepared.simulationHash},correlationId);
      return {attemptId,messageHash,duplicate:false};
    });
  })};
}
