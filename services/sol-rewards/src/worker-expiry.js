import { PublicKey } from '@solana/web3.js';
import { canonicalJson,requireValue,sha256,uuid } from '../../../base44/shared/solRewards/primitives.js';
import { cashRow,cashSource,cashAudit,lockCash } from './cash-common.js';
import { readCashAccount } from './cash-proof.js';
import { workerApprovalQuery,validateWorkerApproval } from './worker-builder.js';
import { MAINNET_GENESIS } from './launch.js';
import { boundedCashRpc } from './cash-rpc.js';
import { transaction } from './database.js';
import { auditWorkerOperation } from './worker-audit.js';

// Expiry alone is insufficient. Release requires a complete archived wallet
// history reconciled through a finalized bank beyond expiry, plus repeated
// absence checks and an unchanged cash cursor. This trusts the configured RPC's
// completeness; unavailable/pruned history must never be configured as complete.
export function createWorkerExpiry({pool,connection,archiveHistoryVerified=false}) {
  requireValue(typeof archiveHistoryVerified==='boolean','INVALID_ARCHIVE_CONFIGURATION');connection=boundedCashRpc(connection);
  return {
    abandonUnsigned:auditWorkerOperation(pool,'abandon',async({attemptId,correlationId=crypto.randomUUID()})=>{
      uuid(attemptId);uuid(correlationId);
      const {rows:[row]}=await pool.query(`${workerApprovalQuery} WHERE a.attempt_id=$1`,[attemptId]);requireValue(row,'WORKER_APPROVAL_REQUIRED');
      return transaction(pool,async client=>{
        await lockCash(client,row.worker_address);
        const {rows:[state]}=await client.query('SELECT * FROM sol_rewards.worker_attempt_state WHERE attempt_id=$1 FOR UPDATE',[attemptId]);
        if(state.outcome==='abandoned')return {attemptId,status:'abandoned',duplicate:true};
        requireValue(state.outcome==='prepared'&&!(await client.query('SELECT 1 FROM sol_rewards.worker_signing_intents WHERE attempt_id=$1',[attemptId])).rowCount,'SIGNING_INTENT_IRREVERSIBLE');
        const evidence={schemaVersion:1,method:'never-signed-approval/v1',attemptId,reservationId:row.reservation_id,messageHash:row.message_hash,workerAddress:row.worker_address,sourceMint:row.source_mint},hash=await sha256(canonicalJson(evidence));
        await client.query(`INSERT INTO sol_rewards.worker_settlements(attempt_id,reservation_id,worker_address,source_mint,purpose,signature,outcome,principal_lamports,fee_lamports,rent_lamports,gross_credit_lamports,burned_units,target_mint,evidence_hash,evidence)
          VALUES($1,$2,$3,$4,$5,NULL,'abandoned',0,0,0,0,0,$6,$7,$8)`,[attemptId,row.reservation_id,row.worker_address,row.source_mint,row.purpose,row.target_mint,hash,evidence]);
        await client.query("UPDATE sol_rewards.cash_reservation_state SET status='settled' WHERE reservation_id=$1",[row.reservation_id]);
        await client.query("UPDATE sol_rewards.worker_attempt_state SET outcome='abandoned' WHERE attempt_id=$1",[attemptId]);
        await cashAudit(client,row,'worker.settled',{attemptId,reservationId:row.reservation_id,evidenceHash:hash,amountLamports:'0',feeLamports:'0',rentLamports:'0',settlementOutcome:'abandoned',burnedUnits:'0'},correlationId);
        return {attemptId,status:'abandoned',duplicate:false};
      });
    }),
    settleExpired:auditWorkerOperation(pool,'expire',async({attemptId,correlationId=crypto.randomUUID()})=>{
    uuid(attemptId);uuid(correlationId);requireValue(archiveHistoryVerified,'ARCHIVE_HISTORY_REQUIRED');
    const {rows:[old]}=await pool.query('SELECT * FROM sol_rewards.worker_settlements WHERE attempt_id=$1',[attemptId]);if(old)return {attemptId,status:old.outcome,duplicate:true};
    const {rows:[row]}=await pool.query(`${workerApprovalQuery} WHERE a.attempt_id=$1`,[attemptId]);requireValue(row?.reservation_status==='frozen','WORKER_APPROVAL_REQUIRED');
    const {rows:[signed]}=await pool.query('SELECT * FROM sol_rewards.worker_signed_transactions WHERE attempt_id=$1',[attemptId]);requireValue(signed?.message_hash===row.message_hash,'SIGNED_WORKER_TRANSACTION_MISMATCH');
    const tx=await validateWorkerApproval(row,await cashSource(pool,row.source_mint));
    requireValue(await connection.getGenesisHash()===MAINNET_GENESIS,'WRONG_CLUSTER');
    const root=await connection.getLatestBlockhashAndContext('finalized');requireValue(Number.isSafeInteger(root.context?.slot)&&root.context.slot>=Number(row.prepared_slot),'STALE_EXPIRY_BANK');
    // Bind height to this exact finalized slot. A separate getBlockHeight read
    // can be newer than the bank used by an RPC pool's absence/history reads.
    const block=await connection.getBlock(root.context.slot,{commitment:'finalized',transactionDetails:'none',rewards:false,maxSupportedTransactionVersion:0});
    const height=block?.blockHeight;requireValue(Number.isSafeInteger(height)&&BigInt(height)>BigInt(row.last_valid_block_height),'WORKER_NOT_EXPIRED');
    const valid=await connection.isBlockhashValid(tx.message.recentBlockhash,{commitment:'finalized',minContextSlot:root.context.slot});requireValue(valid.context?.slot>=root.context.slot&&valid.value===false,'BLOCKHASH_STILL_VALID');
    const worker=await cashRow(pool,row.worker_address);requireValue(worker?.phase==='reading'&&worker.scan_id===null,'CASH_HISTORY_PENDING');
    async function absent(minimumSlot) {
      const status=await connection.getSignatureStatuses([signed.signature],{searchTransactionHistory:true});
      requireValue(Number.isSafeInteger(status.context?.slot)&&status.context.slot>=minimumSlot&&status.value?.length===1&&status.value[0]===null,'WORKER_EXECUTION_UNRESOLVED');
      requireValue(await connection.getTransaction(signed.signature,{commitment:'finalized',maxSupportedTransactionVersion:0})===null,'WORKER_EXECUTION_UNRESOLVED');
      const head=await connection.getSignaturesForAddress(new PublicKey(row.worker_address),{limit:1,minContextSlot:minimumSlot},'finalized');
      requireValue(Array.isArray(head)&&head.length===(worker.checkpoint_signature?1:0)&&(!head.length||head[0].signature===worker.checkpoint_signature&&String(head[0].slot)===worker.checkpoint_slot&&head[0].confirmationStatus==='finalized'),'CASH_HISTORY_STALE');
    }
    await absent(root.context.slot);const cash=await readCashAccount(connection,row.worker_address,root.context.slot);requireValue(cash.balanceLamports===worker.balance_lamports,'CASH_BALANCE_MISMATCH');await absent(Number(cash.slot));
    const evidence={schemaVersion:1,method:'archived-worker-nonexecution/v1',attemptId,reservationId:row.reservation_id,messageHash:row.message_hash,signature:signed.signature,workerAddress:row.worker_address,
      sourceMint:row.source_mint,slot:cash.slot,finalizedBlockHeight:String(height),lastValidBlockHeight:row.last_valid_block_height,checkpointSignature:worker.checkpoint_signature,cursorRevision:worker.revision,balanceLamports:cash.balanceLamports};
    const hash=await sha256(canonicalJson(evidence));
    return transaction(pool,async client=>{
      await lockCash(client,row.worker_address,worker.revision);
      const {rows:[settled]}=await client.query('SELECT outcome FROM sol_rewards.worker_settlements WHERE attempt_id=$1',[attemptId]);if(settled)return {attemptId,status:settled.outcome,duplicate:true};
      await client.query(`INSERT INTO sol_rewards.worker_settlements(attempt_id,reservation_id,worker_address,source_mint,purpose,signature,outcome,principal_lamports,fee_lamports,rent_lamports,gross_credit_lamports,burned_units,target_mint,evidence_hash,evidence)
        VALUES($1,$2,$3,$4,$5,NULL,'expired',0,0,0,0,0,$6,$7,$8)`,[attemptId,row.reservation_id,row.worker_address,row.source_mint,row.purpose,row.target_mint,hash,evidence]);
      await client.query("UPDATE sol_rewards.cash_reservation_state SET status='settled' WHERE reservation_id=$1",[row.reservation_id]);
      await client.query("UPDATE sol_rewards.worker_attempt_state SET outcome='expired',lease_owner=NULL,lease_until=NULL WHERE attempt_id=$1",[attemptId]);
      await cashAudit(client,row,'worker.settled',{attemptId,reservationId:row.reservation_id,evidenceHash:hash,amountLamports:'0',feeLamports:'0',rentLamports:'0',settlementOutcome:'expired',burnedUnits:'0'},correlationId);
      return {attemptId,status:'expired',duplicate:false};
    });
  })};
}
