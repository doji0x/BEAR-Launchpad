import bs58 from 'bs58';
import { canonicalJson, requireValue, RewardError, sha256, uuid } from '../../../base44/shared/solRewards/primitives.js';
import { MAINNET_GENESIS, verifyTransactionSignatures } from './launch.js';
import { checkLaunchFresh, decodeLaunchTransaction, validateStoredApproval } from './mint-signer.js';
import { transaction } from './database.js';
import { appendAudit } from './journal.js';

// The transport has no vault access and cannot create/change signed messages.
// Dispatch is disabled unless an explicitly configured internal caller enables it.
// Reconciliation remains available with dispatch disabled. RPC absence never
// proves non-execution and never returns a mint to inventory.
export function createLaunchDelivery({ pool,connection,registry,allowBroadcast = false,maximumAttempts = 5,leaseSeconds = 60,retrySeconds = 10 }) {
  requireValue(typeof allowBroadcast === 'boolean' && typeof registry?.verifyAndRegister === 'function', 'LAUNCH_DELIVERY_CONFIGURATION_REQUIRED');
  requireValue(Number.isInteger(maximumAttempts) && maximumAttempts > 0 && maximumAttempts <= 20 && Number.isInteger(leaseSeconds) && leaseSeconds >= 1 && leaseSeconds <= 300 && Number.isInteger(retrySeconds) && retrySeconds >= 0 && retrySeconds <= 300, 'INVALID_DELIVERY_LIMIT');
  async function claim(workerId,requestId,maySend) {
    uuid(workerId); if (requestId) uuid(requestId);
    return transaction(pool, async client => {
      const { rows: [lease] } = await client.query(`WITH candidate AS (
        SELECT request_id FROM sol_rewards.launch_submission_state
        WHERE outcome<>'finalized' AND ($2::uuid IS NULL AND outcome='pending' AND available_at<=clock_timestamp() OR request_id=$2)
          AND (NOT $4 OR available_at<=clock_timestamp())
          AND (lease_until IS NULL OR lease_until<clock_timestamp()) ORDER BY available_at,request_id
        FOR UPDATE SKIP LOCKED LIMIT 1
      ) UPDATE sol_rewards.launch_submission_state s SET lease_owner=$1,lease_epoch=s.lease_epoch+1,
        lease_until=clock_timestamp()+($3::int*interval '1 second') FROM candidate c WHERE s.request_id=c.request_id
        RETURNING s.*`, [workerId,requestId ?? null,leaseSeconds,maySend]);
      if (!lease) return null;
      const { rows: [row] } = await client.query(`SELECT a.*,p.manifest,t.transaction_base64,t.transaction_hash,t.signature
        FROM sol_rewards.launch_signed_transactions t JOIN sol_rewards.launch_approvals a USING(request_id)
        JOIN sol_rewards.policies p ON p.policy_hash=a.policy_hash WHERE t.request_id=$1`, [lease.request_id]);
      requireValue(row,'SIGNED_LAUNCH_REQUIRED');
      return { ...row,leaseEpoch: lease.lease_epoch,workerId,outcome: lease.outcome,attemptCount: lease.attempt_count };
    });
  }
  async function record(row,code,{ terminal = null,evidenceHash = null,beforeSend = false } = {}) {
    return transaction(pool, async client => {
      const { rows: [state] } = await client.query(`SELECT * FROM sol_rewards.launch_submission_state
        WHERE request_id=$1 AND lease_owner=$2 AND lease_epoch=$3 AND lease_until>=clock_timestamp() FOR UPDATE`, [row.request_id,row.workerId,row.leaseEpoch]);
      requireValue(state,'LAUNCH_LEASE_LOST');
      if (beforeSend) requireValue(state.outcome === 'pending' && state.attempt_count < maximumAttempts,'LAUNCH_DELIVERY_NOT_AVAILABLE');
      const attemptCount = state.attempt_count + Number(beforeSend);
      await client.query(`INSERT INTO sol_rewards.launch_observations(observation_id,request_id,lease_epoch,code,evidence_hash)
        VALUES($1,$2,$3,$4,$5)`, [crypto.randomUUID(),row.request_id,row.leaseEpoch,code,evidenceHash]);
      await appendAudit(client,`mainnet-beta:${row.source_mint}`,'launch.observed', { sourceMint: row.source_mint,policyHash: row.policy_hash,requestId: row.request_id,signature: row.signature,
        observationCode: code,attemptCount: String(attemptCount),leaseEpoch: String(row.leaseEpoch) }, { correlationId: row.correlationId });
      if (terminal) {
        await client.query('UPDATE sol_rewards.mint_lifecycle SET phase=$2 WHERE source_mint=$1',[row.source_mint,terminal]);
      }
      await client.query(`UPDATE sol_rewards.launch_submission_state SET outcome=$4,attempt_count=$5,
        available_at=clock_timestamp()+($6::int*interval '1 second'),lease_owner=CASE WHEN $7 THEN lease_owner ELSE NULL END,
        lease_until=CASE WHEN $7 THEN lease_until ELSE NULL END WHERE request_id=$1 AND lease_owner=$2 AND lease_epoch=$3`,
      [row.request_id,row.workerId,row.leaseEpoch,terminal ?? state.outcome,attemptCount,retrySeconds,beforeSend]);
      return { requestId: row.request_id,sourceMint: row.source_mint,signature: row.signature,outcome: terminal ?? state.outcome,code,attemptCount,activationEnabled: false };
    });
  }
  async function run({ workerId = crypto.randomUUID(),requestId,maySend,correlationId = crypto.randomUUID() }) {
    uuid(correlationId);
    const row = await claim(workerId,requestId,maySend);
    if (!row) return null;
    row.correlationId = correlationId;
    let launchTransaction;
    try {
      launchTransaction = decodeLaunchTransaction(row.transaction_base64);
      await validateStoredApproval(row,launchTransaction);
      requireValue(await sha256(row.transaction_base64) === row.transaction_hash && bs58.encode(launchTransaction.signatures[0]) === row.signature,'SIGNED_LAUNCH_CORRUPTED');
      await verifyTransactionSignatures(launchTransaction);
    } catch {
      return record(row,'PROGRAM_OR_STATE_CHANGED',{ terminal: 'quarantined' });
    }
    let status,height;
    try {
      requireValue(await connection.getGenesisHash() === MAINNET_GENESIS,'WRONG_CLUSTER');
      const response = await connection.getSignatureStatuses([row.signature],{ searchTransactionHistory: true });
      requireValue(Number.isSafeInteger(response?.context?.slot) && response.context.slot >= Number(row.simulation_slot) && response.value?.length === 1,'STALE_SIGNATURE_STATUS');
      status = response.value[0];
      if (status !== null) requireValue(Number.isSafeInteger(status?.slot) && status.slot >= 0 && status.slot <= response.context.slot && ['processed','confirmed','finalized'].includes(status.confirmationStatus) && Object.hasOwn(status,'err'),'INVALID_SIGNATURE_STATUS');
      height = await connection.getBlockHeight('finalized');
      requireValue(Number.isSafeInteger(height) && height >= 0,'INVALID_BLOCK_HEIGHT');
    } catch { return record(row,'READ_UNAVAILABLE'); }
    if (status?.confirmationStatus === 'finalized') {
      const evidenceHash = await sha256(canonicalJson({ signature: row.signature,slot: status.slot,confirmationStatus: 'finalized',err: status.err }));
      if (status.err !== null) return record(row,'CHAIN_FAILURE',{ terminal: 'quarantined',evidenceHash });
      try { await registry.verifyAndRegister({ requestId: row.request_id,signature: row.signature,correlationId }); }
      catch { return record(row,'LOCK_NOT_VERIFIED',{ terminal: 'quarantined',evidenceHash }); }
      return record(row,'FINALIZED',{ terminal: 'finalized',evidenceHash });
    }
    if (BigInt(height) > BigInt(row.last_valid_block_height)) return record(row,'EXPIRED_UNRESOLVED',{ terminal: 'quarantined' });
    if (status !== null || !maySend || row.outcome === 'quarantined') return record(row,'WAIT_FINALITY');
    if (row.attemptCount >= maximumAttempts) return record(row,'RETRY_LIMIT',{ terminal: 'quarantined' });
    let fresh;
    try { fresh = await checkLaunchFresh(connection,row,launchTransaction,{ requireAllSignatures: true }); }
    catch (error) { return record(row,error instanceof RewardError ? 'PROGRAM_OR_STATE_CHANGED' : 'READ_UNAVAILABLE',error instanceof RewardError ? { terminal: 'quarantined' } : {}); }
    // Commit evidence of the attempt BEFORE the network call. If COMMIT's
    // response is lost, do not send; later recovery checks the same identity.
    await record(row,'SUBMISSION_ATTEMPTED',{ beforeSend: true });
    let signature;
    try {
      signature = await connection.sendRawTransaction(Buffer.from(row.transaction_base64,'base64'), {
        skipPreflight: false,preflightCommitment: 'finalized',minContextSlot: fresh.slot,maxRetries: 0,
      });
    } catch { return record(row,'SUBMISSION_UNKNOWN'); }
    if (signature !== row.signature) return record(row,'PROGRAM_OR_STATE_CHANGED',{ terminal: 'quarantined' });
    return record(row,'SUBMISSION_ACCEPTED');
  }
  return {
    async dispatchOne(options = {}) {
      requireValue(allowBroadcast,'LAUNCH_BROADCAST_DISABLED');
      return run({ requestId: options.requestId,workerId: options.workerId,correlationId: options.correlationId,maySend: true });
    },
    async reconcile({ requestId,workerId,correlationId }) {
      uuid(requestId);
      return run({ requestId,workerId,correlationId,maySend: false });
    },
  };
}
