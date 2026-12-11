import test from 'node:test';
import assert from 'node:assert/strict';
import { auditEvent, chainEvent, emitOperationalEvent, publicFailure } from '../../../base44/shared/solRewards/audit.js';
import { verifyAuditPage } from '../src/journal.js';
import { mint,publicKey } from './fixtures.js';
import { auditEvent as legacyEvent } from '../../../base44/shared/solRewards/audit-v1.js';
import { verificationFailure } from '../../../base44/shared/solRewards/verificationFailure.js';
import { RewardError } from '../../../base44/shared/solRewards/primitives.js';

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

test('frozen v1 and current v2 events verify in the same chain after a writer upgrade', async () => {
  const aggregate = `mainnet-beta:${mint(0)}`, rows = [];
  let previous = '0'.repeat(64);
  for (const [i, create] of [legacyEvent, auditEvent, legacyEvent, auditEvent].entries()) {
    const event = create('auth.denied', { route: 'publicPumpLaunch', reasonCode: 'ADMIN_REQUIRED' }, context());
    const { envelope, eventHash } = await chainEvent(event, String(i+1), previous, new Date().toISOString(), aggregate);
    rows.push({ event_id: event.eventId, aggregate_id: aggregate, sequence: String(i+1), event_hash: eventHash, envelope }); previous = eventHash;
  }
  assert.equal(rows[0].envelope.serviceVersion, 'sol-rewards-foundation/0.1.0');
  assert.equal(rows[1].envelope.serviceVersion, 'sol-rewards/0.6.0');
  emitOperationalEvent({ ...auditEvent('auth.denied',{ route: 'publicPumpLaunch',reasonCode: 'ADMIN_REQUIRED' },context()),serviceVersion: 'sol-rewards/0.2.0' },() => {});
  emitOperationalEvent({ ...auditEvent('auth.denied',{ route: 'publicPumpLaunch',reasonCode: 'ADMIN_REQUIRED' },context()),serviceVersion: 'sol-rewards/0.4.0' },() => {});
  emitOperationalEvent({ ...auditEvent('auth.denied',{ route: 'publicPumpLaunch',reasonCode: 'ADMIN_REQUIRED' },context()),serviceVersion: 'sol-rewards/0.5.0' },() => {});
  assert.deepEqual(await verifyAuditPage(rows), { sequence: '4', eventHash: previous });
  for (const event of rows.map(r => r.envelope)) {
    const { aggregateId: _aggregate, aggregateSequence: _sequence, previousHash: _previous, persistedAt: _persisted, ...base } = event;
    for (const patch of [{ schemaVersion: 99 }, { serviceVersion: 'unreviewed/9.9.9' }, { severity: 'INFO' }, { privateKey: 'SECRET' }]) {
      assert.throws(() => emitOperationalEvent({ ...base, ...patch }, () => assert.fail('Invalid projection exported')));
    }
  }
});

test('waiting diagnostics preserve bounded reasons and reject mismatched retry classes or provider text', () => {
  const fields = { sourceMint: mint(0), policyHash: 'a'.repeat(64), signature: '1'.repeat(64), observationCode: 'VERIFICATION_FAILED' };
  const diagnostic = verificationFailure(new RewardError('PROGRAM_DEPLOYMENT_CHANGED'));
  assert.deepEqual(diagnostic, { verificationReason: 'PROGRAM_DEPLOYMENT_CHANGED', retryClass: 'review_program' });
  const event = auditEvent('history.waiting', { ...fields, ...diagnostic }, context());
  assert.equal(event.schemaVersion, 2); emitOperationalEvent(event, () => {});
  assert.throws(() => auditEvent('history.waiting', { ...fields, ...diagnostic, retryClass: 'retry_rpc' }, context()), /INVALID_VERIFICATION_REASON/);
  assert.throws(() => auditEvent('history.waiting', fields, context()), /INVALID_VERIFICATION_REASON/);
  for (const error of [new Error('https://rpc/?key=SECRET'), new RewardError('SECRET')]) {
    assert.equal(JSON.stringify(verificationFailure(error)).includes('SECRET'), false);
  }
  assert.deepEqual(verificationFailure(new Error('SECRET'), { rpcOnly: true }), { verificationReason: 'RPC_READ_FAILED', retryClass: 'retry_rpc' });
  const observation=auditEvent('worker.observed',{sourceMint:mint(0),policyHash:'a'.repeat(64),workerAddress:publicKey('worker'),attemptId:crypto.randomUUID(),observationCode:'SEND_UNKNOWN',attemptCount:'1',leaseEpoch:'1'},context());
  assert.equal(observation.severity,'WARN');assert.equal(observation.outcome,'unavailable');emitOperationalEvent(observation,()=>{});
});
