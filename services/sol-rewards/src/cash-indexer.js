import { PublicKey } from '@solana/web3.js';
import { address, canonicalJson, requireValue, RewardError, sha256, signature as checkSignature, uuid } from '../../../base44/shared/solRewards/primitives.js';
import { verificationFailure } from '../../../base44/shared/solRewards/verificationFailure.js';
import { transaction } from './database.js';
import { cashAudit, cashControlsHash, cashRow, cashSource, lockCash } from './cash-common.js';
import { proveCashOpening } from './cash-proof.js';
import { MAINNET_GENESIS } from './launch.js';
import { boundedCashRpc } from './cash-rpc.js';

import { verifyObservedCash,recordWorkerSettlement } from './worker-settlement.js';

const unapplied = `SELECT i.* FROM sol_rewards.cash_history_items i WHERE scan_id=$1 AND NOT EXISTS
  (SELECT 1 FROM sol_rewards.cash_transactions t WHERE t.worker_address=i.worker_address AND t.signature=i.signature)`;
const pending=`${unapplied} ORDER BY finalized_slot,ordinal DESC LIMIT 1`;

export function createCashIndexer({ pool,connection }) {
  connection=boundedCashRpc(connection);
  return {
    async open({ sourceMint,correlationId = crypto.randomUUID() }) {
      address(sourceMint); uuid(correlationId);
      const source = await cashSource(pool,sourceMint), workerAddress = source.manifest.workerAddress;
      const controlsHash = await cashControlsHash(source.manifest), existing = await cashRow(pool,workerAddress);
      if (existing) { requireValue(existing.controls_hash === controlsHash,'CASH_WORKER_POLICY_CONFLICT'); return { status: 'existing',workerAddress }; }
      const proof = await proveCashOpening(connection,workerAddress);
      return transaction(pool,async client => {
        const result = await client.query(`INSERT INTO sol_rewards.cash_workers(worker_address,source_mint,policy_hash,controls_hash,opening_slot,opening_hash,opening_evidence)
          VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING RETURNING worker_address`,
        [workerAddress,sourceMint,source.policy_hash,controlsHash,proof.evidence.slot,proof.evidenceHash,proof.evidence]);
        const { rows: [saved] } = await client.query('SELECT * FROM sol_rewards.cash_workers WHERE worker_address=$1',[workerAddress]);
        requireValue(saved.controls_hash === controlsHash,'CASH_WORKER_POLICY_CONFLICT');
        if (result.rowCount) {
          await client.query('INSERT INTO sol_rewards.cash_cursors(worker_address,checkpoint_slot) VALUES($1,$2)',[workerAddress,proof.evidence.slot]);
          await cashAudit(client,saved,'cash.opened',{ slot: proof.evidence.slot,evidenceHash: proof.evidenceHash },correlationId);
        }
        return { status: result.rowCount ? 'opened' : 'existing',workerAddress,executable: false };
      });
    },
    async step({ workerAddress,pageSize = 100,correlationId = crypto.randomUUID() }) {
      address(workerAddress); uuid(correlationId);
      requireValue(Number.isSafeInteger(pageSize) && pageSize >= 1 && pageSize <= 1000,'INVALID_PAGE_SIZE');
      const worker = await cashRow(pool,workerAddress); requireValue(worker,'CASH_WORKER_REQUIRED');
      const waiting = error => transaction(pool,async client => {
        await lockCash(client,workerAddress,worker.revision);
        await cashAudit(client,worker,'cash.waiting',verificationFailure(error),correlationId);
        await client.query('UPDATE sol_rewards.cash_cursors SET revision=revision+1 WHERE worker_address=$1',[workerAddress]);
        return { status: 'waiting',code: error instanceof RewardError ? error.code : 'RPC_READ_FAILED',advanced: false };
      });
      try {
        if (worker.phase === 'reading') {
          let page,items,found;
          try {
            requireValue(await connection.getGenesisHash() === MAINNET_GENESIS,'WRONG_CLUSTER');
            const slot = Number(worker.checkpoint_slot); requireValue(Number.isSafeInteger(slot),'INVALID_CASH_SLOT');
            try { page = await connection.getSignaturesForAddress(new PublicKey(workerAddress),{ limit: pageSize,minContextSlot: slot,
              ...(worker.before_signature ? { before: worker.before_signature } : {}) },'finalized'); }
            catch { throw new RewardError('RPC_READ_FAILED'); }
            requireValue(Array.isArray(page) && page.length <= pageSize,'HISTORY_GAP');
            // Only the explicitly proved empty-wallet bootstrap may end at an
            // empty page. Later scans must find the exact previous signature.
            found = page.length === 0 && worker.checkpoint_signature === null;
            requireValue(page.length > 0 || found,'HISTORY_GAP');
            items=[]; const seen=new Set(); let last=worker.before_slot === null ? null : BigInt(worker.before_slot);
            for (const item of page) {
              checkSignature(item.signature);
              requireValue(!seen.has(item.signature) && item.signature !== worker.before_signature && Number.isSafeInteger(item.slot) && item.slot > 0 &&
                item.confirmationStatus === 'finalized' && Object.hasOwn(item,'err') && (last === null || BigInt(item.slot) <= last),'HISTORY_GAP');
              seen.add(item.signature); last=BigInt(item.slot);
              if (item.signature === worker.checkpoint_signature) { requireValue(item.slot.toString() === worker.checkpoint_slot,'HISTORY_GAP'); found=true; break; }
              requireValue(BigInt(item.slot) >= BigInt(worker.checkpoint_slot),'HISTORY_GAP');
              items.push({ signature: item.signature,slot: item.slot.toString(),failed: item.err !== null });
            }
          } catch(error) { return await waiting(error); }
          return await transaction(pool,async client => {
            await lockCash(client,workerAddress,worker.revision);
            if (!items.length && !worker.scan_id) return { status: 'caught_up',advanced: false };
            const scanId=worker.scan_id ?? crypto.randomUUID(),head=worker.head_signature ?? items[0].signature,headSlot=worker.head_slot ?? items[0].slot;
            for (const [i,item] of items.entries()) await client.query(`INSERT INTO sol_rewards.cash_history_items(scan_id,ordinal,worker_address,signature,finalized_slot,listed_failed)
              VALUES($1,$2,$3,$4,$5,$6)`,[scanId,(BigInt(worker.next_ordinal)+BigInt(i)).toString(),workerAddress,item.signature,item.slot,item.failed]);
            const last=items.at(-1);
            await client.query(`UPDATE sol_rewards.cash_cursors SET revision=revision+1,scan_id=$2,head_signature=$3,head_slot=$4,before_signature=$5,before_slot=$6,
              next_ordinal=next_ordinal+$7,phase=$8 WHERE worker_address=$1`,
            [workerAddress,scanId,head,headSlot,last?.signature ?? worker.before_signature,last?.slot ?? worker.before_slot,items.length,found ? 'applying' : 'reading']);
            await cashAudit(client,worker,'cash.page_saved',{ scanId,itemCount: items.length.toString(),pageHash: await sha256(canonicalJson({ items,found,anchor: worker.checkpoint_signature,before: worker.before_signature })) },correlationId);
            return { status: found ? 'history_ready' : 'page_saved',advanced: true };
          });
        }
        let { rows: [item] } = await pool.query(pending,[worker.scan_id]);
        if (!item) return await transaction(pool,async client => { await lockCash(client,workerAddress,worker.revision); requireValue(false,'CASH_PENDING_ITEM_REQUIRED'); });
        let proof;
        try {
          const {rows:peers}=await pool.query(`${unapplied} AND finalized_slot=$2`,[worker.scan_id,item.finalized_slot]);
          if(peers.length>1){
            const block=await connection.getBlock(Number(item.finalized_slot),{commitment:'finalized',transactionDetails:'signatures',rewards:false,maxSupportedTransactionVersion:0});
            requireValue(Array.isArray(block?.signatures)&&block.signatures.length<=100000&&new Set(block.signatures).size===block.signatures.length&&peers.every(p=>block.signatures.includes(p.signature)),'CASH_BLOCK_ORDER_REQUIRED');
            item=peers.sort((a,b)=>block.signatures.indexOf(a.signature)-block.signatures.indexOf(b.signature))[0];
          }
          proof=await verifyObservedCash(pool,connection,{ workerAddress,signature: item.signature,slot: item.finalized_slot });
          requireValue(proof.evidence.failed === item.listed_failed,'HISTORY_STATUS_CONFLICT');
          requireValue(proof.evidence.preLamports === worker.balance_lamports,'CASH_HISTORY_DISCONTINUITY');
        } catch(error) { return await waiting(error); }
        return await transaction(pool,async client => {
          await lockCash(client,workerAddress,worker.revision); const e=proof.evidence;
          await client.query(`INSERT INTO sol_rewards.cash_transactions(worker_address,signature,finalized_slot,message_hash,pre_lamports,post_lamports,credit_lamports,evidence_hash,evidence,debit_lamports)
            VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,[workerAddress,e.signature,e.slot,e.messageHash,e.preLamports,e.postLamports,e.creditLamports,proof.evidenceHash,e,e.debitLamports??'0']);
          await recordWorkerSettlement(client,proof,correlationId);
          await cashAudit(client,worker,'cash.transaction_verified',{ signature: e.signature,slot: e.slot,amountLamports: e.creditLamports,evidenceHash: proof.evidenceHash },correlationId);
          const remaining=await client.query(pending,[worker.scan_id]);
          if (remaining.rowCount) await client.query('UPDATE sol_rewards.cash_cursors SET balance_lamports=$2,revision=revision+1 WHERE worker_address=$1',[workerAddress,e.postLamports]);
          else {
            await client.query(`UPDATE sol_rewards.cash_cursors SET balance_lamports=$2,checkpoint_signature=head_signature,checkpoint_slot=head_slot,revision=revision+1,
              phase='reading',scan_id=NULL,head_signature=NULL,head_slot=NULL,before_signature=NULL,before_slot=NULL,next_ordinal=0 WHERE worker_address=$1`,[workerAddress,e.postLamports]);
            await cashAudit(client,worker,'cash.checkpointed',{ signature: worker.head_signature,slot: worker.head_slot },correlationId);
          }
          return { status: remaining.rowCount ? 'transaction_applied' : 'caught_up',advanced: true,executable: false };
        });
      } catch(error) { if (error instanceof RewardError && error.code === 'STALE_CASH_CURSOR') return { status: 'stale',advanced: false }; throw error; }
    },
  };
}
