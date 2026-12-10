import bs58 from 'bs58';
import { VersionedTransaction } from '@solana/web3.js';
import { requireValue,sha256,uuid } from '../../../base44/shared/solRewards/primitives.js';
import { MAINNET_GENESIS,verifyTransactionSignatures } from './launch.js';
import { workerApprovalQuery,checkWorkerFresh,validateWorkerApproval } from './worker-builder.js';
import { cashSource,cashAudit } from './cash-common.js';
import { transaction } from './database.js';
import { boundedCashRpc } from './cash-rpc.js';
import { checkWorkerCashFresh } from './worker-cash.js';
import { verificationFailure } from '../../../base44/shared/solRewards/verificationFailure.js';

export function createWorkerDelivery({pool,connection,allowBroadcast=false,maximumAttempts=5,leaseSeconds=60,retrySeconds=10,sendTimeoutMs=10000}) {
  requireValue(typeof allowBroadcast==='boolean'&&Number.isInteger(maximumAttempts)&&maximumAttempts>0&&maximumAttempts<=20&&Number.isInteger(leaseSeconds)&&leaseSeconds>=1&&leaseSeconds<=300&&Number.isInteger(retrySeconds)&&retrySeconds>=0&&retrySeconds<=300&&Number.isInteger(sendTimeoutMs)&&sendTimeoutMs>0&&sendTimeoutMs<=10000,'INVALID_DELIVERY_LIMIT');
  const rpc=boundedCashRpc(connection);
  async function run({attemptId,workerId=crypto.randomUUID(),correlationId=crypto.randomUUID()},maySend) {
    uuid(attemptId);uuid(workerId);uuid(correlationId);
    const row=await transaction(pool,async client=>{
      const {rows:[lease]}=await client.query(`UPDATE sol_rewards.worker_attempt_state SET lease_owner=$2,lease_epoch=lease_epoch+1,lease_until=clock_timestamp()+($3::int*interval '1 second')
        WHERE attempt_id=$1 AND outcome IN ('signed','pending','blocked') AND available_at<=clock_timestamp() AND (lease_until IS NULL OR lease_until<clock_timestamp()) RETURNING *`,[attemptId,workerId,leaseSeconds]);
      if(!lease)return null;
      const {rows:[approval]}=await client.query(`${workerApprovalQuery} WHERE a.attempt_id=$1`,[attemptId]);
      const {rows:[signed]}=await client.query('SELECT * FROM sol_rewards.worker_signed_transactions WHERE attempt_id=$1',[attemptId]);
      requireValue(signed?.message_hash===approval.message_hash,'SIGNED_WORKER_TRANSACTION_MISMATCH');return {...approval,...signed,lease};
    });
    if(!row)return {attemptId,status:'unavailable'};
    async function record(code,{beforeSend=false,blocked=false,cause=null}={}) {
      return transaction(pool,async client=>{
        const {rows:[state]}=await client.query('SELECT * FROM sol_rewards.worker_attempt_state WHERE attempt_id=$1 FOR UPDATE',[attemptId]);
        if(['succeeded','failed','expired'].includes(state.outcome))return {attemptId,status:state.outcome};
        const valid=await client.query('SELECT 1 FROM sol_rewards.worker_attempt_state WHERE attempt_id=$1 AND lease_owner=$2 AND lease_epoch=$3 AND lease_until>=clock_timestamp()',[attemptId,workerId,row.lease.lease_epoch]);requireValue(valid.rowCount===1,'WORKER_LEASE_LOST');
        if(beforeSend)requireValue(['signed','pending'].includes(state.outcome)&&state.attempt_count<maximumAttempts,'WORKER_DELIVERY_UNAVAILABLE');
        const count=state.attempt_count+Number(beforeSend);
        await cashAudit(client,row,'worker.observed',{attemptId,observationCode:code,attemptCount:String(count),leaseEpoch:String(row.lease.lease_epoch)},correlationId);
        if(cause)await cashAudit(client,row,'worker.waiting',{attemptId,stage:'delivery',...verificationFailure(cause)},correlationId);
        await client.query(`UPDATE sol_rewards.worker_attempt_state SET outcome=$2,attempt_count=$3,available_at=clock_timestamp()+($4::int*interval '1 second'),
          lease_owner=CASE WHEN $5 THEN lease_owner ELSE NULL END,lease_until=CASE WHEN $5 THEN lease_until ELSE NULL END WHERE attempt_id=$1`,[attemptId,blocked?'blocked':state.outcome==='blocked'?'blocked':'pending',count,retrySeconds,beforeSend]);
        return {attemptId,signature:row.signature,status:blocked?'blocked':'pending',code,attemptCount:count};
      });
    }
    let tx,source;
    try{
      source=await cashSource(pool,row.source_mint);await validateWorkerApproval(row,source);
      tx=VersionedTransaction.deserialize(Buffer.from(row.transaction_base64,'base64'));
      requireValue(Buffer.from(tx.message.serialize()).toString('base64')===row.message_base64&&await sha256(row.transaction_base64)===row.transaction_hash&&bs58.encode(tx.signatures[0])===row.signature,'SIGNED_WORKER_TRANSACTION_MISMATCH');await verifyTransactionSignatures(tx);
    }catch(cause){return record('INVALID_APPROVAL',{blocked:true,cause});}
    let status,height;
    try{
      requireValue(await rpc.getGenesisHash()===MAINNET_GENESIS,'WRONG_CLUSTER');
      const response=await rpc.getSignatureStatuses([row.signature],{searchTransactionHistory:true});
      requireValue(Number.isSafeInteger(response.context?.slot)&&response.context.slot>=Number(row.prepared_slot)&&response.value?.length===1,'STALE_SIGNATURE_STATUS');status=response.value[0];
      requireValue(status===null||Number.isSafeInteger(status.slot)&&status.slot<=response.context.slot&&['processed','confirmed','finalized'].includes(status.confirmationStatus)&&Object.hasOwn(status,'err'),'INVALID_SIGNATURE_STATUS');
      height=await rpc.getBlockHeight('finalized');requireValue(Number.isSafeInteger(height)&&height>=0,'INVALID_BLOCK_HEIGHT');
    }catch(cause){return record('READ_UNAVAILABLE',{cause});}
    if(status?.confirmationStatus==='finalized')return record('WAIT_CASH_HISTORY');
    if(status!==null)return record('WAIT_FINALITY');
    if(BigInt(height)>BigInt(row.last_valid_block_height))return record('EXPIRED_HELD',{blocked:true});
    if(!maySend||row.outcome==='blocked')return record('WAIT_FINALITY');
    if(row.lease.attempt_count>=maximumAttempts)return record('RETRY_LIMIT',{blocked:true});
    let fresh;
    try{fresh=await checkWorkerFresh(rpc,row,source,{signedTransaction:tx});await checkWorkerCashFresh(pool,rpc,row.worker_address,fresh.slot);}catch(cause){return record('INVALID_APPROVAL',{cause});}
    await record('SEND_ATTEMPT',{beforeSend:true});
    // Network timeout is ambiguous. The persisted signature and identical bytes
    // remain the only retry identity; no reservation or blockhash is replaced.
    let signature,timer;
    try{signature=await Promise.race([connection.sendRawTransaction(Buffer.from(row.transaction_base64,'base64'),{skipPreflight:false,preflightCommitment:'finalized',minContextSlot:fresh.slot,maxRetries:0}),new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('SEND_TIMEOUT')),sendTimeoutMs);})]);}
    catch{return record('SEND_UNKNOWN');}finally{clearTimeout(timer);}
    return record(signature===row.signature?'SEND_ACCEPTED':'INVALID_APPROVAL',{blocked:signature!==row.signature});
  }
  return {async dispatch(options){requireValue(allowBroadcast,'WORKER_BROADCAST_DISABLED');return run(options,true);},async reconcile(options){return run(options,false);}};
}
