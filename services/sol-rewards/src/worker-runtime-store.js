import { address, atomic, canonicalJson, exactKeys, MAX_U64, requireValue, sha256, uuid } from '../../../base44/shared/solRewards/primitives.js';
import { entitlements } from '../../../base44/shared/solRewards/policy.js';
import { verificationFailure } from '../../../base44/shared/solRewards/verificationFailure.js';
import { transaction } from './database.js';
import { cashAudit } from './cash-common.js';

const cycleQuery = `SELECT c.*,s.status,s.finished_at,s.verification_reason,s.retry_class,r.status AS reservation_status,
  a.outcome,EXISTS(SELECT i.attempt_id FROM sol_rewards.worker_signing_intents i WHERE i.attempt_id=c.cycle_id) AS signing_intent
  FROM sol_rewards.runtime_cycles c JOIN sol_rewards.runtime_cycle_state s USING(cycle_id)
  LEFT JOIN sol_rewards.cash_reservation_state r ON r.reservation_id=c.cycle_id
  LEFT JOIN sol_rewards.worker_attempt_state a ON a.attempt_id=c.cycle_id`;

export function createWorkerRuntimeStore({ pool, workerAddress, leaseSeconds = 120 }) {
  address(workerAddress); requireValue(Number.isInteger(leaseSeconds) && leaseSeconds >= 10 && leaseSeconds <= 600, 'RUNTIME_LIMIT_INVALID');
  const audit = (client, row, type, fields) => cashAudit(client, row, type, fields, crypto.randomUUID());
  async function fence(client, lease) {
    uuid(lease.owner); atomic(lease.epoch, { positive: true });
    const { rows: [row] } = await client.query(`SELECT worker_address FROM sol_rewards.runtime_leases
      WHERE worker_address=$1 AND lease_owner=$2 AND lease_epoch=$3 AND lease_until>clock_timestamp() FOR UPDATE`, [workerAddress, lease.owner, lease.epoch]);
    requireValue(row, 'RUNTIME_LEASE_LOST');
  }
  return {
    async acquire(owner) {
      uuid(owner);
      return transaction(pool, async client => {
        await client.query('INSERT INTO sol_rewards.runtime_leases(worker_address) VALUES($1) ON CONFLICT DO NOTHING', [workerAddress]);
        const { rows: [row] } = await client.query(`UPDATE sol_rewards.runtime_leases SET lease_owner=$2,lease_epoch=lease_epoch+1,
          lease_until=clock_timestamp()+make_interval(secs=>$3) WHERE worker_address=$1 AND lease_until<=clock_timestamp() RETURNING lease_epoch::text`, [workerAddress, owner, leaseSeconds]);
        return row ? { owner, epoch: row.lease_epoch } : null;
      });
    },
    async renew(lease) {
      const { rowCount } = await pool.query(`UPDATE sol_rewards.runtime_leases SET lease_until=clock_timestamp()+make_interval(secs=>$4)
        WHERE worker_address=$1 AND lease_owner=$2 AND lease_epoch=$3 AND lease_until>clock_timestamp()`, [workerAddress, lease.owner, lease.epoch, leaseSeconds]);
      requireValue(rowCount === 1, 'RUNTIME_LEASE_LOST');
    },
    async release(lease) {
      await pool.query(`UPDATE sol_rewards.runtime_leases SET lease_owner=NULL,lease_until=clock_timestamp()
        WHERE worker_address=$1 AND lease_owner=$2 AND lease_epoch=$3`, [workerAddress, lease.owner, lease.epoch]);
    },
    async sources(lease, limit) {
      requireValue(Number.isInteger(limit) && limit > 0 && limit <= 100, 'RUNTIME_LIMIT_INVALID');
      return transaction(pool, async client => {
        await fence(client, lease);
        const { rows: [cursor] } = await client.query('SELECT source_cursor FROM sol_rewards.runtime_leases WHERE worker_address=$1', [workerAddress]);
        const select = after => client.query(`SELECT * FROM sol_rewards.reward_sources WHERE manifest->>'workerAddress'=$1
          AND source_mint>$2 ORDER BY source_mint LIMIT $3`, [workerAddress, after, limit]);
        let { rows } = await select(cursor.source_cursor);
        if (!rows.length && cursor.source_cursor) ({ rows } = await select(''));
        if (rows.length) await client.query('UPDATE sol_rewards.runtime_leases SET source_cursor=$2 WHERE worker_address=$1', [workerAddress, rows.at(-1).source_mint]);
        return rows;
      });
    },
    async active(sourceMint) {
      address(sourceMint);
      return (await pool.query(`${cycleQuery} WHERE c.worker_address=$1 AND c.source_mint=$2 AND s.status='active' ORDER BY c.created_at,c.cycle_id`, [workerAddress, sourceMint])).rows;
    },
    async plan(lease, source, input, intervalSeconds) {
      exactKeys(input, ['purpose', 'principalLamports', 'feeCeilingLamports', 'rentCeilingLamports']);
      requireValue(['collection', 'official', 'child'].includes(input.purpose), 'INVALID_PURPOSE');
      for (const field of ['principalLamports', 'feeCeilingLamports', 'rentCeilingLamports']) atomic(input[field], { max: MAX_U64 });
      requireValue(source.manifest.workerAddress === workerAddress && Number.isInteger(intervalSeconds) && intervalSeconds >= 1, 'RUNTIME_SOURCE_REQUIRED');
      return transaction(pool, async client => {
        await fence(client, lease);
        const { rows: [active] } = await client.query(`${cycleQuery} WHERE c.worker_address=$1 AND c.source_mint=$2 AND c.purpose=$3 AND s.status='active'`, [workerAddress, source.source_mint, input.purpose]);
        if (active) return active;
        const { rowCount } = await client.query(`SELECT 1 FROM sol_rewards.runtime_cycles c JOIN sol_rewards.runtime_cycle_state s USING(cycle_id)
          WHERE c.worker_address=$1 AND c.source_mint=$2 AND c.purpose=$3 AND s.finished_at>clock_timestamp()-make_interval(secs=>$4) LIMIT 1`, [workerAddress, source.source_mint, input.purpose, intervalSeconds]);
        if (rowCount) return null;
        const id = crypto.randomUUID(), hash = await sha256(canonicalJson({ workerAddress, policyHash: source.policy_hash, sourceMint: source.source_mint, ...input }));
        await client.query(`INSERT INTO sol_rewards.runtime_cycles(cycle_id,worker_address,source_mint,policy_hash,purpose,principal_lamports,fee_ceiling_lamports,rent_ceiling_lamports,request_hash)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`, [id, workerAddress, source.source_mint, source.policy_hash, input.purpose, input.principalLamports, input.feeCeilingLamports, input.rentCeilingLamports, hash]);
        await client.query('INSERT INTO sol_rewards.runtime_cycle_state(cycle_id,worker_address,source_mint,purpose) VALUES($1,$2,$3,$4)', [id, workerAddress, source.source_mint, input.purpose]);
        const { rows: [row] } = await client.query(`${cycleQuery} WHERE c.cycle_id=$1`, [id]);
        await audit(client, row, 'runtime.planned', { attemptId: id, purpose: input.purpose, amountLamports: input.principalLamports,
          feeLamports: input.feeCeilingLamports, rentLamports: input.rentCeilingLamports, evidenceHash: hash });
        return row;
      });
    },
    async finish(lease, cycle) {
      return transaction(pool, async client => {
        await fence(client, lease);
        const { rowCount } = await client.query(`UPDATE sol_rewards.runtime_cycle_state SET status='finished',finished_at=clock_timestamp()
          WHERE cycle_id=$1 AND worker_address=$2 AND status='active'`, [cycle.cycle_id, workerAddress]);
        if (rowCount) await audit(client, cycle, 'runtime.finished', { attemptId: cycle.cycle_id });
      });
    },
    async waiting(lease, cycle, error) {
      const failure = verificationFailure(error);
      await transaction(pool, async client => {
        await fence(client, lease);
        const { rowCount } = await client.query(`UPDATE sol_rewards.runtime_cycle_state SET verification_reason=$3,retry_class=$4
          WHERE cycle_id=$1 AND worker_address=$2 AND status='active' AND verification_reason IS DISTINCT FROM $3`, [cycle.cycle_id, workerAddress, failure.verificationReason, failure.retryClass]);
        if (rowCount) await audit(client, cycle, 'runtime.waiting', { attemptId: cycle.cycle_id, ...failure });
      });
      return failure;
    },
    async eligible(sourceMint, purpose) {
      address(sourceMint); requireValue(['official', 'child'].includes(purpose), 'INVALID_PURPOSE');
      const { rows: [row] } = await pool.query(`SELECT
        (SELECT coalesce(sum(qualified_worker_lamports),0)::text FROM sol_rewards.cash_verified_qualified WHERE worker_address=$1 AND source_mint=$2) AS qualified,
        (SELECT coalesce(sum(principal_lamports),0)::text FROM sol_rewards.worker_settlements WHERE worker_address=$1 AND source_mint=$2 AND purpose=$3) AS spent,
        (SELECT coalesce(sum(r.principal_lamports),0)::text FROM sol_rewards.cash_reservations r JOIN sol_rewards.cash_reservation_state s USING(reservation_id)
          WHERE r.worker_address=$1 AND r.source_mint=$2 AND r.purpose=$3 AND s.status IN ('reserved','frozen')) AS reserved`, [workerAddress, sourceMint, purpose]);
      const available = BigInt(entitlements(row.qualified)[purpose]) - BigInt(row.spent) - BigInt(row.reserved);
      return available > 0n ? available : 0n;
    },
    async bindings(lease, sourceMint, limit) {
      address(sourceMint); requireValue(Number.isInteger(limit) && limit > 0 && limit <= 100, 'RUNTIME_LIMIT_INVALID');
      return transaction(pool, async client => {
        await fence(client, lease);
        const { rows } = await client.query(`WITH candidates AS (SELECT f.receipt_id,'atomic' AS kind FROM sol_rewards.funding_certificates f JOIN sol_rewards.receipts r USING(receipt_id)
        JOIN sol_rewards.cash_transactions t ON t.worker_address=$1 AND t.signature=r.signature
        WHERE r.source_mint=$2 AND r.recipient=$1 AND f.qualified_worker_lamports>0 AND NOT EXISTS(SELECT 1 FROM sol_rewards.cash_receipt_bindings b WHERE b.receipt_id=f.receipt_id)
        UNION ALL SELECT f.receipt_id,'historical' AS kind FROM sol_rewards.historical_funding_certificates f JOIN sol_rewards.receipts r USING(receipt_id)
        JOIN sol_rewards.cash_transactions t ON t.worker_address=$1 AND t.signature=r.signature
        WHERE r.source_mint=$2 AND r.recipient=$1 AND f.qualified_worker_lamports>0 AND NOT EXISTS(SELECT 1 FROM sol_rewards.historical_cash_bindings b WHERE b.receipt_id=f.receipt_id)
        ) SELECT c.* FROM candidates c LEFT JOIN sol_rewards.runtime_binding_checks b USING(receipt_id,kind)
        ORDER BY b.checked_at NULLS FIRST,c.receipt_id,c.kind LIMIT $3`, [workerAddress, sourceMint, limit]);
        // Record the visit before RPC. A crashing or repeatedly failing binding
        // cannot permanently occupy the front of this source's bounded batch.
        for (const row of rows) await client.query(`INSERT INTO sol_rewards.runtime_binding_checks(receipt_id,kind) VALUES($1,$2)
          ON CONFLICT(receipt_id,kind) DO UPDATE SET checked_at=clock_timestamp()`, [row.receipt_id, row.kind]);
        return rows;
      });
    },
    async status() {
      const { rows: [row] } = await pool.query(`SELECT count(*) FILTER(WHERE status='active')::int AS active,
        count(*) FILTER(WHERE status='finished')::int AS finished,count(*) FILTER(WHERE status='active' AND verification_reason IS NOT NULL)::int AS "withRecordedFailure"
        FROM sol_rewards.runtime_cycle_state WHERE worker_address=$1`, [workerAddress]);
      const { rows: [history] } = await pool.query(`SELECT
        (SELECT count(*)::int FROM sol_rewards.reward_sources WHERE manifest->>'workerAddress'=$1) AS "sourceCount",
        EXISTS(SELECT 1 FROM sol_rewards.cash_workers WHERE worker_address=$1) AS "workerRegistered",
        (SELECT checkpoint_slot::text FROM sol_rewards.cash_cursors WHERE worker_address=$1) AS "cashCheckpointSlot",
        coalesce((SELECT scan_id IS NOT NULL OR phase<>'reading' FROM sol_rewards.cash_cursors WHERE worker_address=$1),true) AS "cashHistoryPending"`, [workerAddress]);
      // A cursor with no open scan is not proof that the RPC head is current.
      // Reservation/signing always perform independent freshness checks.
      return { workerAddress, ...row, ...history };
    },
  };
}
