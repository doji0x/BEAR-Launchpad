import { requireValue, uuid } from '../../../base44/shared/solRewards/primitives.js';
import { transaction } from './database.js';

// At-least-once delivery with a fencing epoch. Consumers deduplicate messageId.
// These are notification jobs only; lease expiry NEVER releases financial funds.
export async function claimMessages(pool, { workerId, topic, limit = 25, leaseSeconds = 60 }) {
  uuid(workerId);
  requireValue(['audit.export', 'receipt.recorded'].includes(topic), 'INVALID_TOPIC');
  requireValue(Number.isInteger(limit) && limit >= 1 && limit <= 100, 'INVALID_LIMIT');
  requireValue(Number.isInteger(leaseSeconds) && leaseSeconds >= 1 && leaseSeconds <= 300, 'INVALID_LIMIT');
  return transaction(pool, async client => {
    const { rows } = await client.query(`WITH candidates AS (
      SELECT d.message_id FROM sol_rewards.outbox_delivery d JOIN sol_rewards.outbox_messages m USING (message_id)
      WHERE m.topic=$1 AND d.delivered_at IS NULL AND d.available_at<=clock_timestamp()
        AND (d.lease_until IS NULL OR d.lease_until<clock_timestamp())
      ORDER BY d.available_at,d.message_id FOR UPDATE OF d SKIP LOCKED LIMIT $2
    ) UPDATE sol_rewards.outbox_delivery d SET lease_owner=$3,lease_epoch=d.lease_epoch+1,
      lease_until=clock_timestamp()+$4 * interval '1 second'
      FROM candidates c WHERE d.message_id=c.message_id RETURNING d.message_id,d.lease_epoch::text`, [topic, limit, workerId, leaseSeconds]);
    if (!rows.length) return [];
    const { rows: events } = await client.query(`SELECT m.message_id,e.envelope,e.event_hash FROM sol_rewards.outbox_messages m
      JOIN sol_rewards.audit_events e USING (event_id) WHERE m.message_id=ANY($1::uuid[])`, [rows.map(row => row.message_id)]);
    return rows.map(row => ({ messageId: row.message_id, leaseEpoch: row.lease_epoch, ...events.find(event => event.message_id === row.message_id) }));
  });
}

export async function acknowledgeMessage(pool, { messageId, workerId, leaseEpoch }) {
  uuid(messageId); uuid(workerId);
  requireValue(typeof leaseEpoch === 'string' && /^[1-9][0-9]{0,17}$/.test(leaseEpoch), 'INVALID_LEASE');
  const result = await pool.query(`UPDATE sol_rewards.outbox_delivery SET delivered_at=clock_timestamp(),lease_owner=NULL,lease_until=NULL
    WHERE message_id=$1 AND lease_owner=$2 AND lease_epoch=$3 AND delivered_at IS NULL AND lease_until>=clock_timestamp()`, [messageId, workerId, leaseEpoch]);
  return result.rowCount === 1;
}
