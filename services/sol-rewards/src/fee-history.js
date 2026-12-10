import { PublicKey } from '@solana/web3.js';
import { address,canonicalJson,requireValue,RewardError,sha256,signature as checkSignature,uuid } from '../../../base44/shared/solRewards/primitives.js';
import { verificationFailure } from '../../../base44/shared/solRewards/verificationFailure.js';
import { cashAudit,cashSource } from './cash-common.js';
import { boundedCashRpc } from './cash-rpc.js';
import { transaction } from './database.js';
import { finalizedTransaction } from './chain-evidence.js';
import { feeHistoryAccounts,replayFeeHistory } from './fee-history-proof.js';
import { readLockedAccounts } from './lock-proof.js';
import { verifyRewardTransaction } from './reward-proof.js';
const pending=`SELECT i.* FROM sol_rewards.fee_history_items i WHERE source_mint=$1 AND scan_id=$2 AND NOT EXISTS
  (SELECT 1 FROM sol_rewards.fee_history_steps s WHERE s.source_mint=i.source_mint AND s.signature=i.signature)`;
const lock=async(client,mint,revision)=>{const {rows:[c]}=await client.query('SELECT * FROM sol_rewards.fee_history_cursors WHERE source_mint=$1 FOR UPDATE',[mint]);requireValue(c&&c.revision===revision,'STALE_FEE_HISTORY');return c;};

export function createFeeHistory({pool,connection}) {
  connection=boundedCashRpc(connection);
  const audit=(client,source,type,fields,id)=>cashAudit(client,{source_mint:source.intent.sourceMint,policy_hash:source.policy_hash,worker_address:source.manifest.workerAddress},type,fields,id);
  return {
    async open({sourceMint,correlationId=crypto.randomUUID()}) {
      uuid(correlationId);const source=await cashSource(pool,sourceMint);
      const existing=await pool.query('SELECT * FROM sol_rewards.fee_history_sources WHERE source_mint=$1',[sourceMint]);if(existing.rowCount)return {status:'existing'};
      const locked=await readLockedAccounts(connection,{intent:source.intent,policy:source.manifest,programPins:source.program_pins,minimumSlot:Number(source.launch_slot),allowZeroSupply:true});
      const accounts=feeHistoryAccounts(sourceMint),native=await connection.getMinimumBalanceForRentExemption(0,'finalized'),token=await connection.getMinimumBalanceForRentExemption(165,'finalized');
      requireValue(Number.isSafeInteger(native)&&native>=0&&Number.isSafeInteger(token)&&token>=0,'UNSAFE_CASH_BALANCE');
      const floors={[accounts.vault]:String(native),[accounts.authority]:String(native),[accounts.ata]:String(token)};
      const evidence={sourceMint,policyHash:source.policy_hash,launchSlot:source.launch_slot,accounts,floors,lock:locked.proof},hash=await sha256(canonicalJson(evidence));
      return await transaction(pool,async client=>{
        const result=await client.query(`INSERT INTO sol_rewards.fee_history_sources(source_mint,policy_hash,launch_slot,accounts,floors,opening_hash,opening_evidence)
          VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING RETURNING source_mint`,[sourceMint,source.policy_hash,source.launch_slot,accounts,floors,hash,evidence]);
        if(result.rowCount){
          const streams=Object.keys(floors).map(address=>({address,checkpoint:null,before:null,head:null,done:false}));
          await client.query('INSERT INTO sol_rewards.fee_history_cursors(source_mint,scan_id,streams,scan_slot) VALUES($1,$2,$3,$4)',[sourceMint,crypto.randomUUID(),JSON.stringify(streams),locked.proof.observedSlot]);
          await audit(client,source,'history_fee.opened',{slot:source.launch_slot,evidenceHash:hash},correlationId);
        }
        return {status:result.rowCount?'opened':'existing',spendable:false};
      });
    },
    async step({sourceMint,pageSize=100,correlationId=crypto.randomUUID()}) {
      uuid(correlationId);requireValue(Number.isInteger(pageSize)&&pageSize>0&&pageSize<=1000,'INVALID_PAGE_SIZE');
      const source=await cashSource(pool,sourceMint),{rows:[row]}=await pool.query(`SELECT s.*,c.* FROM sol_rewards.fee_history_sources s JOIN sol_rewards.fee_history_cursors c USING(source_mint) WHERE source_mint=$1`,[sourceMint]);
      requireValue(row,'FEE_HISTORY_REQUIRED');
      const wait=error=>transaction(pool,async client=>{await lock(client,sourceMint,row.revision);await audit(client,source,'history_fee.waiting',verificationFailure(error),correlationId);
        await client.query('UPDATE sol_rewards.fee_history_cursors SET revision=revision+1 WHERE source_mint=$1',[sourceMint]);return {status:'waiting',code:error instanceof RewardError?error.code:'RPC_READ_FAILED'};});
      try {
        if(row.phase==='reading') {
          const streams=structuredClone(row.streams),stream=streams.find(s=>!s.done);requireValue(stream,'FEE_HISTORY_STREAM_REQUIRED');let items=[];
          try {
            const page=await connection.getSignaturesForAddress(new PublicKey(stream.address),{limit:pageSize,minContextSlot:Number(row.scan_slot),...(stream.before?{before:stream.before}:{})},'finalized');
            requireValue(Array.isArray(page)&&page.length<=pageSize&&(page.length>0||stream.checkpoint===null),'HISTORY_GAP');
            let last=stream.beforeSlot??null;const seen=new Set();
            if(!page.length)stream.done=true;
            for(const item of page){
              checkSignature(item.signature);requireValue(!seen.has(item.signature)&&item.signature!==stream.before&&Number.isSafeInteger(item.slot)&&item.slot>0&&item.confirmationStatus==='finalized'&&Object.hasOwn(item,'err')&&(last===null||item.slot<=last),'HISTORY_GAP');
              seen.add(item.signature);last=item.slot;
              // All three address streams use one finalized upper watermark.
              // A newer fee observed halfway through pagination waits for the
              // next scan; it cannot jump past an earlier, not-yet-read inflow.
              if(BigInt(item.slot)>BigInt(row.scan_slot)){stream.before=item.signature;stream.beforeSlot=item.slot;continue;}
              if(item.signature===stream.checkpoint){stream.done=true;break;}
              if(BigInt(item.slot)<BigInt(source.launch_slot)){requireValue(stream.checkpoint===null,'HISTORY_GAP');stream.done=true;break;}
              stream.head??=item.signature;items.push({signature:item.signature,slot:String(item.slot),failed:item.err!==null});stream.before=item.signature;stream.beforeSlot=item.slot;
            }
          }catch(error){return await wait(error);}
          return await transaction(pool,async client=>{
            await lock(client,sourceMint,row.revision);
            for(const item of items){
              await client.query(`INSERT INTO sol_rewards.fee_history_items(source_mint,scan_id,signature,finalized_slot,listed_failed) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`,[sourceMint,row.scan_id,item.signature,item.slot,item.failed]);
              const {rows:[saved]}=await client.query('SELECT * FROM sol_rewards.fee_history_items WHERE source_mint=$1 AND scan_id=$2 AND signature=$3',[sourceMint,row.scan_id,item.signature]);
              requireValue(saved.finalized_slot===item.slot&&saved.listed_failed===item.failed,'HISTORY_STATUS_CONFLICT');
            }
            await client.query('UPDATE sol_rewards.fee_history_cursors SET streams=$2,phase=$3,revision=revision+1 WHERE source_mint=$1',[sourceMint,JSON.stringify(streams),streams.every(s=>s.done)?'applying':'reading']);
            await audit(client,source,'history_fee.page_saved',{scanId:row.scan_id,itemCount:String(items.length),pageHash:await sha256(canonicalJson({items,streams}))},correlationId);
            return {status:'page_saved'};
          });
        }
        const {rows:items}=await pool.query(`${pending} ORDER BY finalized_slot LIMIT 1000`,[sourceMint,row.scan_id]);
        if(!items.length){
          let nextSlot;try{nextSlot=await connection.getSlot('finalized');requireValue(Number.isSafeInteger(nextSlot)&&BigInt(nextSlot)>=BigInt(row.scan_slot),'STALE_FEE_HISTORY_BANK');}catch(error){return await wait(error);}
          return await transaction(pool,async client=>{
          await lock(client,sourceMint,row.revision);
          const streams=row.streams.map(s=>({address:s.address,checkpoint:s.head??s.checkpoint,before:null,head:null,done:false}));
          await client.query("UPDATE sol_rewards.fee_history_cursors SET scan_id=$2,streams=$3,scan_slot=$4,phase='reading',revision=revision+1 WHERE source_mint=$1",[sourceMint,crypto.randomUUID(),JSON.stringify(streams),String(nextSlot)]);
          return {status:'caught_up'};
        });}
        let item,index,chain,replay,proofs,blockHash;
        try {
          const slot=items[0].finalized_slot;
          const block=await connection.getBlock(Number(slot),{commitment:'finalized',transactionDetails:'signatures',rewards:false,maxSupportedTransactionVersion:0});
          requireValue(block&&Array.isArray(block.signatures)&&block.signatures.length<=100000&&new Set(block.signatures).size===block.signatures.length,'FEE_BLOCK_ORDER_REQUIRED');
          // Read every candidate at the oldest slot; LIMIT must never omit an
          // earlier transaction within a busy block.
          const sameSlot=(await pool.query(`${pending} AND finalized_slot=$3`,[sourceMint,row.scan_id,slot])).rows;
          requireValue(sameSlot.every(x=>block.signatures.includes(x.signature)),'FEE_BLOCK_ORDER_REQUIRED');
          item=sameSlot.sort((a,b)=>block.signatures.indexOf(a.signature)-block.signatures.indexOf(b.signature))[0];index=block.signatures.indexOf(item.signature);blockHash=block.blockhash;
          address(blockHash);
        }catch(error){return await wait(error);}
        try {
          const priorStep=(await pool.query('SELECT finalized_slot,block_index FROM sol_rewards.fee_history_steps WHERE source_mint=$1 ORDER BY sequence DESC LIMIT 1',[sourceMint])).rows[0];
          requireValue(!priorStep||BigInt(item.finalized_slot)>BigInt(priorStep.finalized_slot)||item.finalized_slot===priorStep.finalized_slot&&index>priorStep.block_index,'FEE_HISTORY_ORDER_CONFLICT');
          chain=await finalizedTransaction(connection,item.signature,item.finalized_slot);
          requireValue((chain.tx.meta.err!==null)===item.listed_failed,'HISTORY_STATUS_CONFLICT');
          if(item.signature===source.launch_signature){proofs=[];replay={state:row.balances,flows:[],qualifications:[],openingLaunch:true};}
          else {
            const verified=await verifyRewardTransaction({connection,intent:source.intent,policy:source.manifest,programPins:source.program_pins,launchSignature:source.launch_signature,launchSlot:source.launch_slot,signature:item.signature,expectedSlot:item.finalized_slot});
            proofs=verified.distributions;
            replay=await replayFeeHistory({chain,sourceMint,prior:row.balances,floors:row.floors,payouts:proofs});
          }
        }catch(error){return await wait(error);}
        const evidence={schemaVersion:1,sourceMint,sequence:(BigInt(row.sequence)+1n).toString(),previousHash:row.evidence_hash,signature:item.signature,slot:item.finalized_slot,blockIndex:index,blockHash,messageHash:chain.messageHash,replay};
        const hash=await sha256(canonicalJson(evidence));
        return await transaction(pool,async client=>{
          await lock(client,sourceMint,row.revision);
          await client.query(`INSERT INTO sol_rewards.fee_history_steps(source_mint,sequence,signature,finalized_slot,block_index,previous_hash,step_hash,evidence) VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,[sourceMint,evidence.sequence,item.signature,item.finalized_slot,index,row.evidence_hash,hash,evidence]);
          for(const q of replay.qualifications){
            const proof=proofs.find(p=>p.evidenceHash===q.payoutEvidenceHash);if(!proof?.receipt)continue;
            const {rows:[receipt]}=await client.query('SELECT * FROM sol_rewards.receipts WHERE source_mint=$1 AND signature=$2 AND instruction_path=$3',[sourceMint,item.signature,q.instructionPath]);
            requireValue(receipt?.evidence_hash===q.payoutEvidenceHash,'RECEIPT_INDEX_REQUIRED');
            const certificate={schemaVersion:1,method:'canonical-fee-history/v1',receiptId:receipt.receipt_id,sourceMint,stepHash:hash,payoutEvidenceHash:q.payoutEvidenceHash,qualifiedWorkerLamports:q.qualifiedWorkerLamports};
            const certificateHash=await sha256(canonicalJson(certificate));
            await client.query(`INSERT INTO sol_rewards.historical_funding_certificates(receipt_id,source_mint,step_hash,qualified_worker_lamports,payout_hash,certificate_hash,evidence) VALUES($1,$2,$3,$4,$5,$6,$7)`,[receipt.receipt_id,sourceMint,hash,q.qualifiedWorkerLamports,q.payoutEvidenceHash,certificateHash,certificate]);
            await audit(client,source,'history_fee.qualified',{receiptId:receipt.receipt_id,amountLamports:q.qualifiedWorkerLamports,evidenceHash:certificateHash},correlationId);
          }
          await client.query('UPDATE sol_rewards.fee_history_cursors SET balances=$2,sequence=$3,evidence_hash=$4,revision=revision+1 WHERE source_mint=$1',[sourceMint,replay.state,evidence.sequence,hash]);
          await audit(client,source,'history_fee.applied',{signature:item.signature,slot:item.finalized_slot,evidenceHash:hash},correlationId);
          return {status:'applied',signature:item.signature};
        });
      }catch(error){if(error instanceof RewardError&&error.code==='STALE_FEE_HISTORY')return {status:'stale'};if(error instanceof RewardError)return wait(error);throw error;}
    },
  };
}
