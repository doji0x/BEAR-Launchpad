import { auditEvent as v1Event, emitOperationalEvent as validateV1 } from './audit-v1.js';
import { atomic, canonicalJson, exactKeys, hashValue, requireValue, uuid } from './primitives.js';
import { validateVerificationFailure } from './verificationFailure.js';
export { chainEvent, publicFailure } from './audit-v1.js';

// v1 is frozen in audit-v1.js. A writer release is independent of its schema:
// add reviewed writer identities here without invalidating historical records.
const writerVersion = 'sol-rewards/0.2.0';
const schema2Writers = Object.freeze(['sol-rewards/0.2.0']);
const reassessmentEvents = Object.freeze({
  'funding.reassessment_queued': [],
  'funding.reassessment_requested': ['requestId'],
  'funding.reassessment_started': ['leaseEpoch','attemptCount'],
  'funding.reassessment_finished': ['leaseEpoch','assessmentOutcome'],
});

function reassessmentEvent(type, fields, context) {
  const required = ['sourceMint','policyHash','receiptId',...reassessmentEvents[type]];
  if (type === 'funding.reassessment_finished') {
    requireValue(['held','qualified','already_qualified','retry','blocked'].includes(fields.assessmentOutcome), 'INVALID_OBSERVATION');
    if (['retry','blocked'].includes(fields.assessmentOutcome)) {
      required.push('verificationReason','retryClass'); validateVerificationFailure(fields);
    } else { required.push('evidenceHash'); hashValue(fields.evidenceHash); }
  }
  exactKeys(fields, required);
  if (Object.hasOwn(fields,'requestId')) uuid(fields.requestId);
  if (Object.hasOwn(fields,'leaseEpoch')) atomic(fields.leaseEpoch, { positive: true });
  if (Object.hasOwn(fields,'attemptCount')) atomic(fields.attemptCount, { positive: true, max: 5n });
  const base = v1Event('receipt.duplicate', { sourceMint: fields.sourceMint, policyHash: fields.policyHash, receiptId: fields.receiptId }, context);
  return { ...base, ...fields, eventType: type,
    severity: fields.assessmentOutcome === 'retry' ? 'ERROR' : fields.assessmentOutcome === 'blocked' ? 'WARN' : 'INFO',
    outcome: fields.assessmentOutcome === 'retry' ? 'unavailable' : fields.assessmentOutcome === 'blocked' ? 'denied' : 'success' };
}

export function auditEvent(type, fields, context) {
  requireValue(fields && Object.getPrototypeOf(fields) === Object.prototype, 'INVALID_FIELDS');
  let event;
  if (Object.hasOwn(reassessmentEvents, type)) event = reassessmentEvent(type, fields, context);
  else if (type === 'history.waiting') {
    const { verificationReason, retryClass, ...legacyFields } = fields;
    validateVerificationFailure({ verificationReason, retryClass });
    event = { ...v1Event(type, legacyFields, context), verificationReason, retryClass };
  } else event = v1Event(type, fields, context);
  return { ...event, schemaVersion: 2, serviceVersion: writerVersion };
}

export function validateAuditEvent(event) {
  requireValue(event && Object.getPrototypeOf(event) === Object.prototype, 'INVALID_EVENT');
  if (event.schemaVersion === 1) { validateV1(event, () => {}); return; }
  const { eventType, correlationId, occurredAt, schemaVersion, eventId, serviceVersion, cluster, severity, outcome, ...fields } = event;
  requireValue(schemaVersion === 2 && schema2Writers.includes(serviceVersion), 'INVALID_EVENT'); uuid(eventId);
  const checked = auditEvent(eventType, fields, { correlationId, occurredAt });
  requireValue(cluster === checked.cluster && severity === checked.severity && outcome === checked.outcome, 'INVALID_EVENT');
  requireValue(canonicalJson({ ...checked, eventId, serviceVersion }) === canonicalJson(event), 'INVALID_EVENT');
}

export function emitOperationalEvent(event, sink = line => console.info(line)) {
  validateAuditEvent(event);
  sink(JSON.stringify(event));
}
