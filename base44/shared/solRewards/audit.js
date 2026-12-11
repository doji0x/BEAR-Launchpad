import { auditEvent as v1Event, emitOperationalEvent as validateV1 } from './audit-v1.js';
import { address, atomic, canonicalJson, exactKeys, hashValue, requireValue, signature, uuid } from './primitives.js';
import { validateVerificationFailure } from './verificationFailure.js';
export { chainEvent, publicFailure } from './audit-v1.js';

// v1 is frozen in audit-v1.js. A writer release is independent of its schema:
// add reviewed writer identities here without invalidating historical records.
const writerVersion = 'sol-rewards/0.7.0';
const schema2Writers = Object.freeze(['sol-rewards/0.2.0','sol-rewards/0.3.0','sol-rewards/0.4.0','sol-rewards/0.5.0','sol-rewards/0.6.0','sol-rewards/0.7.0']);
const cashEvents = Object.freeze({
  'runtime.planned': ['attemptId','purpose','amountLamports','feeLamports','rentLamports','evidenceHash'],
  'runtime.finished': ['attemptId'],
  'runtime.waiting': ['attemptId','verificationReason','retryClass'],
  'worker.waiting': ['attemptId','stage','verificationReason','retryClass'],
  'worker.prepared': ['attemptId','reservationId','messageHash','evidenceHash'],
  'worker.signing': ['attemptId','messageHash'],
  'worker.custody_saved': ['attemptId','messageHash','evidenceHash'],
  'worker.signed': ['attemptId','signature','messageHash','evidenceHash'],
  'worker.observed': ['attemptId','observationCode','attemptCount','leaseEpoch'],
  'worker.settled': ['attemptId','reservationId','evidenceHash','amountLamports','feeLamports','rentLamports','settlementOutcome','burnedUnits'],
  'history_fee.opened': ['slot','evidenceHash'],
  'history_fee.page_saved': ['scanId','itemCount','pageHash'],
  'history_fee.applied': ['signature','slot','evidenceHash'],
  'history_fee.qualified': ['receiptId','amountLamports','evidenceHash'],
  'history_fee.waiting': ['verificationReason','retryClass'],
  'cash.history_bound': ['receiptId','signature','amountLamports','evidenceHash'],
  'cash.opened': ['slot','evidenceHash'],
  'cash.page_saved': ['scanId','itemCount','pageHash'],
  'cash.transaction_verified': ['signature','slot','amountLamports','evidenceHash'],
  'cash.checkpointed': ['signature','slot'],
  'cash.waiting': ['verificationReason','retryClass'],
  'cash.receipt_bound': ['receiptId','signature','amountLamports','evidenceHash'],
  'cash.seed_bound': ['requestId','signature','amountLamports','evidenceHash'],
  'cash.reserved': ['reservationId','purpose','amountLamports','feeLamports','rentLamports','evidenceHash'],
  'cash.frozen': ['reservationId'],
  'cash.cancelled': ['reservationId'],
  'cash.reservation_rejected': ['reservationId','verificationReason','retryClass'],
});
function cashEvent(type,fields,context) {
  exactKeys(fields,['sourceMint','policyHash','workerAddress',...cashEvents[type]]);
  address(fields.workerAddress);
  const validators={ slot: atomic,evidenceHash: hashValue,scanId: uuid,itemCount: atomic,pageHash: hashValue,signature,amountLamports: atomic,
    stage: value => requireValue(['prepare','sign','recover','delivery','expire','abandon'].includes(value),'INVALID_STAGE'),
    settlementOutcome: value => requireValue(['succeeded','failed','expired','abandoned'].includes(value),'INVALID_OBSERVATION'),burnedUnits: atomic,
    attemptId: uuid,messageHash: hashValue,attemptCount: atomic,leaseEpoch: atomic,observationCode: value => requireValue(['SEND_ATTEMPT','SEND_ACCEPTED','SEND_UNKNOWN','WAIT_FINALITY','WAIT_CASH_HISTORY','READ_UNAVAILABLE','EXPIRED_HELD','RETRY_LIMIT','INVALID_APPROVAL'].includes(value),'INVALID_OBSERVATION'),
    receiptId: uuid,requestId: uuid,reservationId: uuid,feeLamports: atomic,rentLamports: atomic,
    purpose: value => requireValue(['official','child','collection'].includes(value),'INVALID_PURPOSE') };
  for (const field of cashEvents[type]) if (validators[field]) validators[field](fields[field]);
  const rejected=['cash.waiting','cash.reservation_rejected','history_fee.waiting','worker.waiting','runtime.waiting'].includes(type);
  if (rejected) validateVerificationFailure(fields);
  const unavailable=type==='worker.observed'&&['SEND_UNKNOWN','READ_UNAVAILABLE','EXPIRED_HELD','RETRY_LIMIT','INVALID_APPROVAL'].includes(fields.observationCode);
  const failed=type==='worker.settled'&&fields.settlementOutcome==='failed';
  const base=v1Event('policy.registered',{ sourceMint: fields.sourceMint,policyHash: fields.policyHash },context);
  return { ...base,...fields,eventType: type,severity: rejected||unavailable||failed ? 'WARN' : 'INFO',outcome: rejected||failed ? 'denied' : unavailable?'unavailable':'success' };
}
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
  if (['auth.denied','auth.unavailable'].includes(type) && fields.route === 'solRewardsLaunch') {
    event = { ...v1Event(type,{ ...fields,route: 'publicPumpLaunch' },context),route: fields.route };
  } else if (['launch.official_reserved','launch.challenged'].includes(type)) {
    const extra = type === 'launch.official_reserved' ? ['deploymentId','templateHash'] : ['challengeId','intentHash'];
    exactKeys(fields,['sourceMint','policyHash','requestId','actorRef',...extra]);
    uuid(fields.requestId); hashValue(fields.actorRef); uuid(fields[extra[0]]); hashValue(fields[extra[1]]);
    event = { ...v1Event('policy.registered',{ sourceMint: fields.sourceMint,policyHash: fields.policyHash },context),...fields,eventType: type };
  } else if (Object.hasOwn(cashEvents,type)) event = cashEvent(type,fields,context);
  else if (Object.hasOwn(reassessmentEvents, type)) event = reassessmentEvent(type, fields, context);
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
