import test from 'node:test';
import assert from 'node:assert/strict';
import { auditEvent, chainEvent, emitOperationalEvent, publicFailure } from '../../../base44/shared/solRewards/audit.js';
import { verifyAuditPage } from '../src/journal.js';
import { mint } from './fixtures.js';

const context = () => ({ correlationId: crypto.randomUUID() });
test('strict events never serialize arbitrary errors, secrets, nested metadata or headers', () => {
  const secret = 'never-export-me';
  for (const field of ['privateKey', 'seedPhrase', 'headers', 'error', 'metadata', 'context', 'message', 'signedTransaction']) {
    assert.throws(() => auditEvent('auth.denied', { route: 'publicPumpLaunch', reasonCode: 'ADMIN_REQUIRED', [field]: { secret } }, context()), /INVALID_FIELDS/);
  }
  const logs = [];
  emitOperationalEvent(auditEvent('auth.denied', { route: 'publicPumpLaunch', reasonCode: 'ADMIN_REQUIRED' }, context()), line => logs.push(line));
  assert.equal(logs.length, 1); assert.doesNotThrow(() => JSON.parse(logs[0])); assert.ok(!logs[0].includes(secret));
  assert.deepEqual(publicFailure(new Error(`postgres://user:${secret}@host`)), { code: 'INTERNAL_ERROR', status: 500 });
});

test('control characters, oversized fields and unrecognized event types fail closed', () => {
  for (const route of ['publicPumpLaunch\r\nforged', 'x'.repeat(100000)]) assert.throws(() => auditEvent('auth.denied', { route, reasonCode: 'ADMIN_REQUIRED' }, context()));
  assert.throws(() => auditEvent('made.up', {}, context()));
  assert.throws(() => auditEvent('auth.denied', { route: 'publicPumpLaunch', reasonCode: 'ADMIN_REQUIRED', actorRef: 'leaked-secret' }, context()));
});

test('audit chain detects modified evidence, missing records and wrong sequence', async () => {
  const first = auditEvent('auth.denied', { route: 'publicPumpLaunch', reasonCode: 'ADMIN_REQUIRED' }, context());
  const aggregate = `mainnet-beta:${mint(0)}`;
  const a = await chainEvent(first, '1', '0'.repeat(64), new Date().toISOString(), aggregate);
  const row = { event_id: first.eventId, aggregate_id: aggregate, sequence: '1', event_hash: a.eventHash, envelope: a.envelope };
  assert.deepEqual(await verifyAuditPage([row]), { sequence: '1', eventHash: a.eventHash });
  const corrupt = structuredClone(row); corrupt.envelope.reasonCode = 'UNAUTHENTICATED';
  await assert.rejects(verifyAuditPage([corrupt]), /AUDIT_HASH_MISMATCH/);
  await assert.rejects(verifyAuditPage([{ ...row, sequence: '2' }]), /AUDIT_SEQUENCE_MISMATCH/);
  await assert.rejects(verifyAuditPage([row], { sequence: '1', eventHash: a.eventHash }), /AUDIT_SEQUENCE_MISMATCH/);
});
