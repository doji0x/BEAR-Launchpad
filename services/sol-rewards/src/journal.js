import { auditEvent, chainEvent } from '../../../base44/shared/solRewards/audit.js';
import { canonicalJson, hashValue, requireValue, sha256 } from '../../../base44/shared/solRewards/primitives.js';

export async function enqueue(client, eventId, topic) {
  const messageId = crypto.randomUUID();
  await client.query('INSERT INTO sol_rewards.outbox_messages (message_id,event_id,topic) VALUES ($1,$2,$3)', [messageId, eventId, topic]);
  await client.query('INSERT INTO sol_rewards.outbox_delivery (message_id) VALUES ($1)', [messageId]);
}

export async function appendAudit(client, aggregateId, type, fields, context) {
  const event = auditEvent(type, fields, context);
  await client.query('INSERT INTO sol_rewards.audit_heads (aggregate_id) VALUES ($1) ON CONFLICT DO NOTHING', [aggregateId]);
  const { rows: [head] } = await client.query('SELECT sequence::text,event_hash FROM sol_rewards.audit_heads WHERE aggregate_id=$1 FOR UPDATE', [aggregateId]);
  const sequence = (BigInt(head.sequence) + 1n).toString();
  const { envelope, eventHash } = await chainEvent(event, sequence, head.event_hash, new Date().toISOString(), aggregateId);
  await client.query('INSERT INTO sol_rewards.audit_events (event_id,aggregate_id,sequence,event_hash,envelope) VALUES ($1,$2,$3,$4,$5)', [event.eventId, aggregateId, sequence, eventHash, envelope]);
  await client.query('UPDATE sol_rewards.audit_heads SET sequence=$2,event_hash=$3 WHERE aggregate_id=$1', [aggregateId, sequence, eventHash]);
  await enqueue(client, event.eventId, 'audit.export');
  return { eventId: event.eventId, sequence, eventHash };
}

// Page-wise verification supports external checkpoints. It does not establish
// authenticity against a database owner who can rewrite the entire history.
export async function verifyAuditPage(rows, { sequence = '0', eventHash = '0'.repeat(64) } = {}) {
  hashValue(eventHash);
  for (const row of rows) {
    const expected = (BigInt(sequence) + 1n).toString();
    const envelope = row.envelope;
    requireValue(row.aggregate_id === envelope.aggregateId, 'AUDIT_AGGREGATE_MISMATCH');
    requireValue(envelope.aggregateSequence === expected && envelope.previousHash === eventHash, 'AUDIT_SEQUENCE_MISMATCH');
    requireValue(row.event_id === envelope.eventId && String(row.sequence) === expected, 'AUDIT_SEQUENCE_MISMATCH');
    const { aggregateId: _aggregate, aggregateSequence: _sequence, previousHash: _previous, persistedAt, schemaVersion, eventId: _id, eventType, correlationId, occurredAt, serviceVersion, cluster, severity, outcome, ...fields } = envelope;
    requireValue(schemaVersion === 1 && typeof persistedAt === 'string', 'INVALID_EVENT');
    const checked = auditEvent(eventType, fields, { correlationId, occurredAt });
    requireValue(serviceVersion === checked.serviceVersion && cluster === checked.cluster && severity === checked.severity && outcome === checked.outcome, 'INVALID_EVENT');
    requireValue(await sha256(canonicalJson(envelope)) === row.event_hash, 'AUDIT_HASH_MISMATCH');
    sequence = expected; eventHash = row.event_hash;
  }
  return { sequence, eventHash };
}
