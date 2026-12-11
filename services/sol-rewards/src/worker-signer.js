import bs58 from 'bs58';
import { requireValue,sha256,uuid } from '../../../base44/shared/solRewards/primitives.js';
import { verifyTransactionSignatures } from './launch.js';
import { cashSource,cashAudit,lockCash } from './cash-common.js';
import { workerApprovalQuery,checkWorkerFresh,validateWorkerApproval } from './worker-builder.js';
import { boundedCashRpc } from './cash-rpc.js';
import { transaction } from './database.js';
import { checkWorkerCashFresh } from './worker-cash.js';
import { auditWorkerOperation } from './worker-audit.js';

const result=r=>({attemptId:r.attempt_id,signature:r.signature,messageHash:r.message_hash,transactionHash:r.transaction_hash});
// The managed signer receives only a persisted approved message. It must enforce
// worker identity and idempotence by attempt/message hash at its custody boundary.
// Environment custody is an explicit server-only adapter, never an automatic
// fallback. This boundary accepts no caller-provided message.
export function createWorkerSigner({pool,connection,managedSigner,allowSigning=false}) {
  requireValue(typeof allowSigning==='boolean'&&typeof managedSigner?.signMessage==='function','WORKER_CUSTODY_REQUIRED');
  connection=boundedCashRpc(connection);
  async function persist(row,tx,signature,correlationId) {
    const attemptId=row.attempt_id;
    requireValue(signature instanceof Uint8Array&&signature.length===64,'INVALID_TRANSACTION_SIGNATURE');
    tx.signatures[0]=Uint8Array.from(signature);await verifyTransactionSignatures(tx);
    const base64=Buffer.from(tx.serialize()).toString('base64'),hash=await sha256(base64),id=bs58.encode(signature);
    return transaction(pool,async client=>{
      await lockCash(client,row.worker_address);
      const {rows:[state]}=await client.query('SELECT * FROM sol_rewards.worker_attempt_state WHERE attempt_id=$1 FOR UPDATE',[attemptId]);
      requireValue(['signing','signed'].includes(state.outcome),'WORKER_SIGNING_UNAVAILABLE');
      const insert=await client.query(`INSERT INTO sol_rewards.worker_signed_transactions(attempt_id,signature,message_hash,transaction_base64,transaction_hash)
        VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING RETURNING *`,[attemptId,id,row.message_hash,base64,hash]);
      const saved=insert.rows[0]??(await client.query('SELECT * FROM sol_rewards.worker_signed_transactions WHERE attempt_id=$1',[attemptId])).rows[0];
      requireValue(saved?.transaction_base64===base64&&saved.transaction_hash===hash,'WORKER_SIGNING_CONFLICT');
      if(insert.rowCount){
        await client.query("UPDATE sol_rewards.worker_attempt_state SET outcome='signed' WHERE attempt_id=$1",[attemptId]);
        await cashAudit(client,row,'worker.signed',{attemptId,signature:id,messageHash:row.message_hash,evidenceHash:hash},correlationId);
      }
      return result(saved);
    });
  }
  return {signApproved:auditWorkerOperation(pool,'sign',async({attemptId,correlationId=crypto.randomUUID()})=>{
    uuid(attemptId);uuid(correlationId);requireValue(allowSigning,'WORKER_SIGNING_DISABLED');
    const {rows:[row]}=await pool.query(`${workerApprovalQuery} WHERE a.attempt_id=$1`,[attemptId]);requireValue(row,'WORKER_APPROVAL_REQUIRED');
    const source=await cashSource(pool,row.source_mint),tx=await validateWorkerApproval(row,source);
    const {rows:[prior]}=await pool.query('SELECT * FROM sol_rewards.worker_signed_transactions WHERE attempt_id=$1',[attemptId]);
    if(prior)return result(prior);
    requireValue(row.reservation_status==='frozen'&&['prepared','signing'].includes(row.outcome),'WORKER_SIGNING_UNAVAILABLE');
    await checkWorkerFresh(connection,row,source);
    const cash=await checkWorkerCashFresh(pool,connection,row.worker_address,Number(row.prepared_slot));
    const concurrent=await transaction(pool,async client=>{
      await lockCash(client,row.worker_address,cash.revision);
      const {rows:[saved]}=await client.query('SELECT * FROM sol_rewards.worker_signed_transactions WHERE attempt_id=$1',[attemptId]);if(saved)return saved;
      const {rows:[state]}=await client.query('SELECT * FROM sol_rewards.worker_attempt_state WHERE attempt_id=$1 FOR UPDATE',[attemptId]);
      requireValue(['prepared','signing'].includes(state.outcome),'WORKER_SIGNING_UNAVAILABLE');
      await client.query('INSERT INTO sol_rewards.worker_signing_intents(attempt_id,message_hash) VALUES($1,$2) ON CONFLICT DO NOTHING',[attemptId,row.message_hash]);
      const {rows:[intent]}=await client.query('SELECT * FROM sol_rewards.worker_signing_intents WHERE attempt_id=$1',[attemptId]);requireValue(intent.message_hash===row.message_hash,'WORKER_SIGNING_CONFLICT');
      await client.query("UPDATE sol_rewards.worker_attempt_state SET outcome='signing' WHERE attempt_id=$1",[attemptId]);
      await cashAudit(client,row,'worker.signing',{attemptId,messageHash:row.message_hash},correlationId);
      return null;
    });
    if(concurrent)return result(concurrent);
    // A lost COMMIT response throws before custody. Replays use identical bytes,
    // even when a previous signing response was lost. No fresh blockhash is used.
    const signature=await managedSigner.signMessage({workerAddress:row.worker_address,attemptId,messageHash:row.message_hash},tx.message.serialize());
    return persist(row,tx,signature,correlationId);
  }),recoverSigned:auditWorkerOperation(pool,'recover',async({attemptId,correlationId=crypto.randomUUID()})=>{
    uuid(attemptId);uuid(correlationId);
    const {rows:[row]}=await pool.query(`${workerApprovalQuery} WHERE a.attempt_id=$1`,[attemptId]);requireValue(row,'WORKER_APPROVAL_REQUIRED');
    const tx=await validateWorkerApproval(row,await cashSource(pool,row.source_mint));
    const {rows:[prior]}=await pool.query('SELECT * FROM sol_rewards.worker_signed_transactions WHERE attempt_id=$1',[attemptId]);if(prior)return result(prior);
    const {rows:[intent]}=await pool.query('SELECT * FROM sol_rewards.worker_signing_intents WHERE attempt_id=$1',[attemptId]);
    requireValue(intent?.message_hash===row.message_hash&&row.reservation_status==='frozen'&&row.outcome==='signing','WORKER_SIGNING_UNAVAILABLE');
    requireValue(typeof managedSigner.recoverSignature==='function','CUSTODY_RECOVERY_REQUIRED');
    // Read an already-issued custody result, even after expiry or with signing
    // paused. This interface must never generate a signature or broadcast.
    const signature=await managedSigner.recoverSignature({workerAddress:row.worker_address,attemptId,messageHash:row.message_hash});
    requireValue(signature!==null,'CUSTODY_RESULT_UNAVAILABLE');return persist(row,tx,signature,correlationId);
  })};
}
