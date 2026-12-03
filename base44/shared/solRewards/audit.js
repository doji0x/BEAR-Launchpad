import { address, atomic, canonicalJson, hashValue, requireValue, RewardError, sha256, signature, uuid } from './primitives.js';

const events = {
  'auth.denied': ['route', 'reasonCode'],
  'auth.unavailable': ['route', 'reasonCode'],
  'request.failed': ['route', 'reasonCode'],
  'policy.registered': ['sourceMint', 'policyHash'],
  'launch.approved': ['sourceMint', 'policyHash', 'requestId', 'intentHash', 'messageHash', 'deploymentHash', 'simulationHash', 'slot', 'stage'],
  'reward_lock.verified': ['sourceMint', 'policyHash', 'requestId', 'signature', 'evidenceHash', 'stateHash', 'deploymentHash', 'slot', 'sharingConfig'],
  'reward_lock.rejected': ['sourceMint', 'policyHash', 'requestId', 'reasonCode'],
  'receipt.accepted': ['sourceMint', 'policyHash', 'receiptId', 'signature', 'instructionPath', 'amountLamports', 'slot', 'evidenceHash'],
  'receipt.duplicate': ['sourceMint', 'policyHash', 'receiptId'],
  'allocation.credited': ['sourceMint', 'policyHash', 'receiptId', 'amountLamports', 'purpose'],
};
const reasons = ['UNAUTHENTICATED', 'ADMIN_REQUIRED', 'AUTH_UNAVAILABLE', 'INTERNAL_ERROR', 'LOCK_NOT_VERIFIED'];
const optional = ['targetMint', 'causationId', 'actorRef', 'traceId', 'spanId'];
const serviceVersion = 'sol-rewards-foundation/0.1.0';
const validators = {
  sourceMint: address, targetMint: address, sharingConfig: address, policyHash: hashValue, evidenceHash: hashValue, actorRef: hashValue,
  intentHash: hashValue, messageHash: hashValue, deploymentHash: hashValue, simulationHash: hashValue, stateHash: hashValue,
  receiptId: uuid, requestId: uuid, causationId: uuid, signature,
  amountLamports: atomic, slot: atomic,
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
  const rejected = type === 'auth.denied' || type === 'reward_lock.rejected';
  const unavailable = type === 'auth.unavailable' || type === 'request.failed';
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
