import { uuid } from '../../../base44/shared/solRewards/primitives.js';
import { verificationFailure } from '../../../base44/shared/solRewards/verificationFailure.js';
import { cashAudit } from './cash-common.js';
import { transaction } from './database.js';

export function auditWorkerOperation(pool,stage,operation) {
  return async input=>{
    try{return await operation(input);}catch(error){
      try{uuid(input?.attemptId);if(input.reservationId)uuid(input.reservationId);}catch{throw error;}
      const {rows:[row]}=await pool.query(`SELECT worker_address,source_mint,policy_hash FROM sol_rewards.worker_approvals WHERE attempt_id=$1
        UNION ALL SELECT worker_address,source_mint,policy_hash FROM sol_rewards.cash_reservations WHERE reservation_id=$2 LIMIT 1`,[input.attemptId,input.reservationId??null]);
      if(row)await transaction(pool,client=>cashAudit(client,row,'worker.waiting',{attemptId:input.attemptId,stage,...verificationFailure(error)},input.correlationId??crypto.randomUUID()));
      throw error;
    }
  };
}
