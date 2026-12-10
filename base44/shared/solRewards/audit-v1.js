// Frozen schema v1. Keep its event fields, service identity and classifications
// unchanged so old persisted/exported records remain independently verifiable.
import { address, atomic, canonicalJson, hashValue, requireValue, RewardError, sha256, signature, uuid } from './primitives.js';

const events = {
  'auth.denied': ['route', 'reasonCode'],
  'auth.unavailable': ['route', 'reasonCode'],
  'request.failed': ['route', 'reasonCode'],
  'policy.registered': ['sourceMint', 'policyHash'],
  'launch.approved': ['sourceMint', 'policyHash', 'requestId', 'intentHash', 'messageHash', 'deploymentHash', 'simulationHash', 'slot', 'stage'],
  'mint.inventory_added': ['sourceMint', 'envelopeHash'],
  'mint.reserved': ['sourceMint', 'policyHash', 'requestId', 'actorRef'],
  'mint.prepared': ['sourceMint', 'policyHash', 'requestId', 'messageHash'],
  'mint.signing_authorized': ['sourceMint', 'policyHash', 'requestId', 'messageHash', 'transactionHash'],
  'mint.signing_replayed': ['sourceMint', 'policyHash', 'requestId', 'messageHash', 'transactionHash'],
  'mint.signing_rejected': ['sourceMint', 'policyHash', 'requestId', 'reasonCode'],
  'mint.signing_unresolved': ['sourceMint', 'policyHash', 'requestId', 'reasonCode'],
  'mint.signed': ['sourceMint', 'policyHash', 'requestId', 'messageHash', 'transactionHash', 'signature'],
  'mint.quarantined': ['sourceMint', 'policyHash', 'requestId', 'reasonCode'],
  'mint.retired': ['sourceMint', 'policyHash', 'requestId', 'actorRef'],
  'launch.observed': ['sourceMint', 'policyHash', 'requestId', 'signature', 'observationCode', 'attemptCount', 'leaseEpoch'],
  'reward_lock.verified': ['sourceMint', 'policyHash', 'requestId', 'signature', 'evidenceHash', 'stateHash', 'deploymentHash', 'slot', 'sharingConfig'],
  'reward_lock.rejected': ['sourceMint', 'policyHash', 'requestId', 'reasonCode'],
  'receipt.accepted': ['sourceMint', 'policyHash', 'receiptId', 'signature', 'instructionPath', 'amountLamports', 'slot', 'evidenceHash'],
  'receipt.duplicate': ['sourceMint', 'policyHash', 'receiptId'],
  'distribution.verified': ['sourceMint', 'policyHash', 'signature', 'instructionPath', 'amountLamports', 'treasuryLamports', 'slot', 'evidenceHash'],
  'history.page_saved': ['sourceMint', 'policyHash', 'scanId', 'pageHash', 'itemCount', 'revision'],
  'history.transaction_verified': ['sourceMint', 'policyHash', 'signature', 'slot', 'observationCode'],
  'history.checkpointed': ['sourceMint', 'policyHash', 'signature', 'slot', 'revision'],
  'history.waiting': ['sourceMint', 'policyHash', 'signature', 'observationCode'],
  'allocation.credited': ['sourceMint', 'policyHash', 'receiptId', 'amountLamports', 'purpose'],
  'funding.held': ['sourceMint', 'policyHash', 'receiptId', 'evidenceHash', 'amountLamports', 'reasonCode'],
  'funding.qualified': ['sourceMint', 'policyHash', 'receiptId', 'evidenceHash', 'amountLamports', 'heldLamports'],
  'allocation.qualified': ['sourceMint', 'policyHash', 'receiptId', 'amountLamports', 'purpose'],
};
const reasons = ['UNAUTHENTICATED', 'ADMIN_REQUIRED', 'AUTH_UNAVAILABLE', 'INTERNAL_ERROR', 'LOCK_NOT_VERIFIED', 'RESERVATION_EXPIRED', 'MINT_UNUSABLE', 'SIGNING_NOT_VERIFIED', 'SIGNING_UNAVAILABLE',
  'UNPROVEN_FUNDING','NO_PROVEN_CREATOR_FEES','ATOMIC_CREATOR_SWEEPS','UNSUPPORTED_COLLECTION','AMBIGUOUS_FUNDING_EVENT','INVALID_FUNDING_EVENT',
  'INVALID_FUNDING_TRANSFER','UNSUPPORTED_FUNDING_TRANSFER','POOL_FEE_TRANSFER_REQUIRED','POOL_FEE_TRANSFER_MISMATCH','POOL_FORWARD_REQUIRED',
  'FUNDING_BALANCES_REQUIRED','UNSAFE_FUNDING_BALANCE','FUNDING_TOTAL_MISMATCH','FUNDING_VAULT_OUTFLOW'];
const observations = ['SUBMISSION_ATTEMPTED','SUBMISSION_ACCEPTED','SUBMISSION_UNKNOWN','WAIT_FINALITY','READ_UNAVAILABLE','EXPIRED_UNRESOLVED','CHAIN_FAILURE','LOCK_NOT_VERIFIED','PROGRAM_OR_STATE_CHANGED','RETRY_LIMIT','FINALIZED',
  'HISTORY_GAP','VERIFICATION_FAILED','HISTORY_FAILED_TRANSACTION','HISTORY_IRRELEVANT_TRANSACTION','HISTORY_DISTRIBUTION'];
const optional = ['targetMint', 'causationId', 'actorRef', 'traceId', 'spanId'];
const serviceVersion = 'sol-rewards-foundation/0.1.0';
const validators = {
  sourceMint: address, targetMint: address, sharingConfig: address, policyHash: hashValue, evidenceHash: hashValue, actorRef: hashValue,
  intentHash: hashValue, messageHash: hashValue, deploymentHash: hashValue, simulationHash: hashValue, stateHash: hashValue,
  envelopeHash: hashValue, transactionHash: hashValue,
  receiptId: uuid, requestId: uuid, causationId: uuid, signature, scanId: uuid, pageHash: hashValue,
  amountLamports: atomic, treasuryLamports: atomic, heldLamports: atomic, slot: atomic, itemCount: atomic, revision: atomic,
  attemptCount: atomic, leaseEpoch: value => atomic(value, { positive: true }),
  observationCode: value => requireValue(observations.includes(value), 'INVALID_OBSERVATION'),
  traceId: value => requireValue(typeof value === 'string' && /^(?!0{32}$)[a-f0-9]{32}$/.test(value), 'INVALID_TRACE'),
  spanId: value => requireValue(typeof value === 'string' && /^(?!0{16}$)[a-f0-9]{16}$/.test(value), 'INVALID_TRACE'),
  instructionPath: value => requireValue(typeof value === 'string' && /^(0|[1-9][0-9]{0,4})(\/(0|[1-9][0-9]{0,4})){0,7}$/.test(value), 'INVALID_PATH'),
  route: value => requireValue(['publicPumpLaunch', 'launchPumpCoin', 'atomicV1PumpLaunch', 'solRewards'].includes(value), 'INVALID_ROUTE'),
  reasonCode: value => requireValue(reasons.includes(value), 'INVALID_REASON'),
  purpose: value => requireValue(['official', 'child', 'operations'].includes(value), 'INVALID_PURPOSE'),
  stage: value => requireValue(['create_lock', 'create_lock_buy'].includes(value), 'INVALID_LAUNCH_STAGE'),
};

// No arbitrary message, error, metadata, headers or context field is accepted.
export function auditEvent(type, fields, { correlationId, occurredAt = new Date().toISOString() } = {}) {
  requireValue(Object.hasOwn(events, type), 'INVALID_EVENT');
  requireValue(fields && Object.getPrototypeOf(fields) === Object.prototype, 'INVALID_FIELDS');
  const required = events[type];
  requireValue(required.every(key => Object.hasOwn(fields, key)), 'INVALID_FIELDS');
  requireValue(Object.keys(fields).every(key => required.includes(key) || optional.includes(key)), 'INVALID_FIELDS');
  for (const [key, value] of Object.entries(fields)) validators[key](value);
  requireValue(!fields.spanId || fields.traceId, 'INVALID_TRACE');
  uuid(correlationId);
  requireValue(typeof occurredAt === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(occurredAt) && new Date(occurredAt).toISOString() === occurredAt, 'INVALID_TIME');
  const rejected = type === 'auth.denied' || type === 'reward_lock.rejected' || type === 'mint.quarantined' || type === 'mint.signing_rejected' ||
    (type === 'funding.held' && !['UNSUPPORTED_COLLECTION','NO_PROVEN_CREATOR_FEES','ATOMIC_CREATOR_SWEEPS','UNPROVEN_FUNDING','FUNDING_BALANCES_REQUIRED'].includes(fields.reasonCode)) ||
    (type === 'history.waiting' && ['HISTORY_GAP','VERIFICATION_FAILED'].includes(fields.observationCode)) ||
    (type === 'launch.observed' && ['EXPIRED_UNRESOLVED','CHAIN_FAILURE','LOCK_NOT_VERIFIED','PROGRAM_OR_STATE_CHANGED','RETRY_LIMIT'].includes(fields.observationCode));
  const unavailable = type === 'auth.unavailable' || type === 'request.failed' || type === 'mint.signing_unresolved' ||
    (type === 'funding.held' && ['UNPROVEN_FUNDING','FUNDING_BALANCES_REQUIRED'].includes(fields.reasonCode)) ||
    (type === 'history.waiting' && fields.observationCode === 'READ_UNAVAILABLE') ||
    (type === 'launch.observed' && ['SUBMISSION_UNKNOWN','READ_UNAVAILABLE'].includes(fields.observationCode));
  return { schemaVersion: 1, serviceVersion, cluster: 'mainnet-beta', eventId: crypto.randomUUID(), eventType: type,
    severity: unavailable ? 'ERROR' : rejected ? 'WARN' : 'INFO', outcome: unavailable ? 'unavailable' : rejected ? 'denied' : 'success',
    correlationId, occurredAt, ...fields };
}

export async function chainEvent(event, aggregateSequence, previousHash, persistedAt, aggregateId) {
  atomic(aggregateSequence, { positive: true }); hashValue(previousHash);
  requireValue(typeof aggregateId === 'string' && aggregateId.startsWith('mainnet-beta:'), 'INVALID_AGGREGATE');
  const sourceMint = aggregateId.slice('mainnet-beta:'.length); address(sourceMint);
  requireValue(!event.sourceMint || event.sourceMint === sourceMint, 'INVALID_AGGREGATE');
  const envelope = { ...event, aggregateId, aggregateSequence, previousHash, persistedAt };
  return { envelope, eventHash: await sha256(canonicalJson(envelope)) };
}

export function publicFailure(error) {
  // Raw provider/SQL exceptions can contain credentials and executable payloads.
  if (error instanceof RewardError) return { code: error.code, status: error.status };
  return { code: 'INTERNAL_ERROR', status: 500 };
}

export function emitOperationalEvent(event, sink = line => console.info(line)) {
  // Revalidate projections even when called with an object from a caller.
  const { eventType, correlationId, occurredAt, schemaVersion, eventId, serviceVersion: version, cluster, severity, outcome, ...fields } = event;
  requireValue(schemaVersion === 1, 'INVALID_EVENT'); uuid(eventId);
  const checked = auditEvent(eventType, fields, { correlationId, occurredAt });
  requireValue(version === checked.serviceVersion && cluster === checked.cluster && severity === checked.severity && outcome === checked.outcome, 'INVALID_EVENT');
  sink(JSON.stringify(event));
}
