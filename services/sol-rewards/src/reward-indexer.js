import { PublicKey } from '@solana/web3.js';
import { address, canonicalJson, requireValue, RewardError, sha256, signature as validSignature, uuid } from '../../../base44/shared/solRewards/primitives.js';
import { validateLaunchIntent } from '../../../base44/shared/solRewards/launchIntent.js';
import { appendAudit } from './journal.js';
import { transaction } from './database.js';
import { recordVerifiedReceipt } from './ledger.js';
import { verifyRewardTransaction } from './reward-proof.js';
import { pump } from './pump-adapter.js';
import { MAINNET_GENESIS } from './launch.js';
import { recordFundingAssessment } from './funding-ledger.js';
import { verificationFailure } from '../../../base44/shared/solRewards/verificationFailure.js';

const cursorQuery = 'SELECT * FROM sol_rewards.reward_cursors WHERE cluster=$1 AND source_mint=$2';
const pendingQuery = `SELECT i.* FROM sol_rewards.reward_history_items i
  WHERE i.scan_id=$1 AND NOT EXISTS (SELECT 1 FROM sol_rewards.reward_history_results r WHERE r.scan_id=i.scan_id AND r.ordinal=i.ordinal)
  ORDER BY i.ordinal DESC LIMIT 1`;
const identity = source => [source.cluster, source.source_mint];
const aggregate = source => `${source.cluster}:${source.source_mint}`;
const fields = source => ({ sourceMint: source.source_mint, policyHash: source.policy_hash });
async function lockCursor(client, source, revision) {
  const { rows: [current] } = await client.query(`${cursorQuery} FOR UPDATE`, identity(source));
  requireValue(current && current.revision === revision, 'STALE_REWARD_CURSOR');
  return current;
}

function validatePage(page, cursor, limit) {
  requireValue(Array.isArray(page) && page.length > 0 && page.length <= limit, 'HISTORY_GAP');
  const seen = new Set(), items = []; let previousSlot = cursor.before_slot === null ? null : BigInt(cursor.before_slot), found = false;
  for (const item of page) {
    validSignature(item.signature);
    requireValue(!seen.has(item.signature) && item.signature !== cursor.before_signature && Number.isSafeInteger(item.slot) && item.slot > 0 && item.confirmationStatus === 'finalized', 'HISTORY_GAP');
    requireValue(previousSlot === null || BigInt(item.slot) <= previousSlot, 'HISTORY_GAP');
    seen.add(item.signature); previousSlot = BigInt(item.slot);
    if (item.signature === cursor.checkpoint_signature) {
      requireValue(item.slot.toString() === cursor.checkpoint_slot, 'HISTORY_GAP');
      found = true; break;
    }
    requireValue(BigInt(item.slot) >= BigInt(cursor.checkpoint_slot), 'HISTORY_GAP');
    // Do not trust the list's success flag for crediting; getTransaction must agree.
    requireValue(Object.hasOwn(item, 'err'), 'HISTORY_GAP');
    items.push({ signature: item.signature, slot: item.slot.toString(), failed: item.err !== null });
  }
  return { items, found };
}

async function persistDistributions(client, source, verified, correlationId) {
  for (const [index,proof] of verified.distributions.entries()) {
    const e = proof.evidence;
    const credit = proof.receipt ? await recordVerifiedReceipt(client, proof.receipt, { correlationId }) : null;
    const inserted = await client.query(`INSERT INTO sol_rewards.distribution_proofs
      (cluster,source_mint,signature,instruction_path,policy_hash,finalized_slot,treasury_lamports,worker_lamports,worker_receipt_id,evidence_hash,evidence)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT DO NOTHING RETURNING evidence_hash`,
    [e.cluster,e.sourceMint,e.signature,e.instructionPath,e.policyHash,e.slot,e.treasuryLamports,e.workerLamports,credit?.receiptId ?? null,proof.evidenceHash,e]);
    if (!inserted.rowCount) {
      const { rows: [old] } = await client.query(`SELECT evidence_hash,evidence FROM sol_rewards.distribution_proofs
        WHERE cluster=$1 AND signature=$2 AND instruction_path=$3 AND source_mint=$4`, [e.cluster,e.signature,e.instructionPath,e.sourceMint]);
      requireValue(old?.evidence_hash === proof.evidenceHash && canonicalJson(old.evidence) === canonicalJson(e), 'DISTRIBUTION_PROOF_CONFLICT');
    }
    await appendAudit(client, aggregate(source), 'distribution.verified', { ...fields(source), signature: e.signature, instructionPath: e.instructionPath,
      amountLamports: e.workerLamports, treasuryLamports: e.treasuryLamports, slot: e.slot, evidenceHash: proof.evidenceHash }, { correlationId });
    if (credit) await recordFundingAssessment(client,{ receiptId: credit.receiptId,payout: proof,assessment: verified.fundingAssessments[index],correlationId });
  }
}

// One bounded page or transaction per call. A scheduler may run independent
// sources concurrently; optimistic revisions fence same-source stale workers.
// No generic verifier callback is accepted at this production boundary.
export function createRewardIndexer({ pool, connection }) {
  return {
    async step({ sourceMint, pageSize = 100, correlationId = crypto.randomUUID() }) {
      address(sourceMint); uuid(correlationId);
      requireValue(Number.isSafeInteger(pageSize) && pageSize >= 1 && pageSize <= 1000, 'INVALID_PAGE_SIZE');
      const { rows: [source] } = await pool.query('SELECT * FROM sol_rewards.reward_sources WHERE cluster=$1 AND source_mint=$2', ['mainnet-beta',sourceMint]);
      requireValue(source, 'REWARD_LOCK_UNVERIFIED');
      await validateLaunchIntent(source.intent, source.manifest);
      requireValue(source.intent.sourceMint === sourceMint && source.intent.policyHash === source.policy_hash && pump.feeSharingConfigPda(new PublicKey(sourceMint)).toBase58() === source.sharing_config, 'REWARD_SOURCE_MISMATCH');
      validSignature(source.launch_signature);
      await transaction(pool, async client => {
        const inserted = await client.query(`INSERT INTO sol_rewards.reward_cursors(cluster,source_mint,checkpoint_signature,checkpoint_slot)
          VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING source_mint`, [...identity(source),source.launch_signature,source.launch_slot]);
        if (inserted.rowCount) await appendAudit(client, aggregate(source), 'history.checkpointed', { ...fields(source),
          signature: source.launch_signature, slot: source.launch_slot, revision: '0' }, { correlationId });
      });
      const { rows: [cursor] } = await pool.query(cursorQuery, identity(source));
      const waiting = async (observationCode, diagnostic, signature = cursor.checkpoint_signature) => transaction(pool, async client => {
        await lockCursor(client, source, cursor.revision);
        await appendAudit(client, aggregate(source), 'history.waiting', { ...fields(source), signature, observationCode, ...diagnostic }, { correlationId });
        // Fence this observation too, preventing a late observer from describing
        // a newer cursor or flooding duplicate alerts after another worker advances.
        await client.query('UPDATE sol_rewards.reward_cursors SET revision=revision+1 WHERE cluster=$1 AND source_mint=$2', identity(source));
        return { status: 'waiting', code: observationCode, advanced: false };
      });
      try {
        if (cursor.phase === 'reading') {
          let page;
          try {
            requireValue(Number.isSafeInteger(Number(cursor.checkpoint_slot)), 'HISTORY_GAP');
            requireValue(await connection.getGenesisHash() === MAINNET_GENESIS, 'WRONG_CLUSTER');
            page = await connection.getSignaturesForAddress(new PublicKey(source.sharing_config), {
              limit: pageSize, minContextSlot: Number(cursor.checkpoint_slot), ...(cursor.before_signature ? { before: cursor.before_signature } : {}),
            }, 'finalized');
          } catch (error) { return await waiting(error instanceof RewardError ? 'VERIFICATION_FAILED' : 'READ_UNAVAILABLE', verificationFailure(error, { rpcOnly: true })); }
          let checked;
          try { checked = validatePage(page, cursor, pageSize); } catch { return await waiting('HISTORY_GAP', verificationFailure(new RewardError('HISTORY_GAP'))); }
          const { items, found } = checked;
          const pageHash = await sha256(canonicalJson({ items, found, anchor: cursor.checkpoint_signature, before: cursor.before_signature }));
          return await transaction(pool, async client => {
            await lockCursor(client, source, cursor.revision);
            if (!items.length && cursor.scan_id === null) {
              await client.query('UPDATE sol_rewards.reward_cursors SET revision=revision+1 WHERE cluster=$1 AND source_mint=$2', identity(source));
              await appendAudit(client, aggregate(source), 'history.checkpointed', { ...fields(source), signature: cursor.checkpoint_signature, slot: cursor.checkpoint_slot, revision: (BigInt(cursor.revision)+1n).toString() }, { correlationId });
              return { status: 'caught_up', advanced: false };
            }
            const scanId = cursor.scan_id ?? crypto.randomUUID(), head = cursor.head_signature ?? items[0].signature, headSlot = cursor.head_slot ?? items[0].slot;
            for (let i = 0; i < items.length; i++) {
              const item = items[i];
              await client.query(`INSERT INTO sol_rewards.reward_history_items(scan_id,ordinal,cluster,source_mint,signature,finalized_slot,listed_failed)
                VALUES($1,$2,$3,$4,$5,$6,$7)`, [scanId,(BigInt(cursor.next_ordinal)+BigInt(i)).toString(),...identity(source),item.signature,item.slot,item.failed]);
            }
            const last = items.at(-1);
            await client.query(`UPDATE sol_rewards.reward_cursors SET revision=revision+1,scan_id=$3,head_signature=$4,head_slot=$5,
              before_signature=$6,before_slot=$7,next_ordinal=next_ordinal+$8,phase=$9 WHERE cluster=$1 AND source_mint=$2`,
            [...identity(source),scanId,head,headSlot,last?.signature ?? cursor.before_signature,last?.slot ?? cursor.before_slot,items.length,found ? 'applying' : 'reading']);
            await appendAudit(client, aggregate(source), 'history.page_saved', { ...fields(source), scanId, pageHash, itemCount: items.length.toString(), revision: (BigInt(cursor.revision)+1n).toString() }, { correlationId });
            return { status: found ? 'history_ready' : 'page_saved', itemCount: items.length, advanced: true };
          });
        }
        const { rows: [item] } = await pool.query(pendingQuery, [cursor.scan_id]);
        if (!item) return await transaction(pool, async client => {
          // Another worker may have committed the last item after our cursor
          // read. Distinguish that ordinary race from missing durable work.
          await lockCursor(client, source, cursor.revision);
          requireValue(false, 'HISTORY_PENDING_ITEM_REQUIRED');
        });
        let verified;
        try {
          verified = await verifyRewardTransaction({ connection, intent: source.intent, policy: source.manifest, programPins: source.program_pins,
            launchSignature: source.launch_signature, launchSlot: source.launch_slot, signature: item.signature, expectedSlot: item.finalized_slot });
          requireValue((verified.outcome === 'failed') === item.listed_failed, 'HISTORY_STATUS_CONFLICT');
        } catch (error) {
          return await waiting(error instanceof RewardError && error.code !== 'FINALIZED_HISTORY_UNAVAILABLE' ? 'VERIFICATION_FAILED' : 'READ_UNAVAILABLE', verificationFailure(error), item.signature);
        }
        return await transaction(pool, async client => {
          await lockCursor(client, source, cursor.revision);
          await persistDistributions(client, source, verified, correlationId);
          await client.query(`INSERT INTO sol_rewards.reward_history_results(scan_id,ordinal,outcome,message_hash,distribution_count)
            VALUES($1,$2,$3,$4,$5)`, [item.scan_id,item.ordinal,verified.outcome,verified.messageHash,verified.distributions.length]);
          await appendAudit(client, aggregate(source), 'history.transaction_verified', { ...fields(source), signature: item.signature, slot: item.finalized_slot,
            observationCode: { failed: 'HISTORY_FAILED_TRANSACTION', irrelevant: 'HISTORY_IRRELEVANT_TRANSACTION', distributed: 'HISTORY_DISTRIBUTION' }[verified.outcome] }, { correlationId });
          const remaining = await client.query(pendingQuery, [cursor.scan_id]);
          if (remaining.rowCount) {
            await client.query('UPDATE sol_rewards.reward_cursors SET revision=revision+1 WHERE cluster=$1 AND source_mint=$2', identity(source));
          } else {
            await client.query(`UPDATE sol_rewards.reward_cursors SET checkpoint_signature=head_signature,checkpoint_slot=head_slot,
              revision=revision+1,phase='reading',scan_id=NULL,head_signature=NULL,head_slot=NULL,before_signature=NULL,before_slot=NULL,next_ordinal=0
              WHERE cluster=$1 AND source_mint=$2`, identity(source));
            await appendAudit(client, aggregate(source), 'history.checkpointed', { ...fields(source), signature: cursor.head_signature, slot: cursor.head_slot, revision: (BigInt(cursor.revision)+1n).toString() }, { correlationId });
          }
          return { status: remaining.rowCount ? 'transaction_applied' : 'caught_up', outcome: verified.outcome, distributionCount: verified.distributions.length, advanced: true };
        });
      } catch (error) {
        if (error instanceof RewardError && error.code === 'STALE_REWARD_CURSOR') return { status: 'stale', advanced: false };
        // Storage errors propagate: never log success or move a cursor following
        // a failed audit/credit/COMMIT. Replay uses the same persisted item.
        throw error;
      }
    },
  };
}
