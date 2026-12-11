import { address, exactKeys, hashValue, requireValue, RewardError, signature, uuid } from '../../../base44/shared/solRewards/primitives.js';
import { createPrivateServer, privateToken, privateUrl } from './private-http.js';

function signingResult(value, attemptId) {
  exactKeys(value, ['attemptId', 'signature', 'messageHash', 'transactionHash']);
  requireValue(value.attemptId === attemptId, 'PRIVATE_SIGNER_RESPONSE_INVALID');
  signature(value.signature); hashValue(value.messageHash); hashValue(value.transactionHash);
  return value;
}

export function createWorkerSignerServer({ pool, signer, workerAddress, token, log }) {
  address(workerAddress);
  const route = method => ({ action: method, handle: async (body, correlationId) => {
    exactKeys(body, ['attemptId']); uuid(body.attemptId);
    // Scope even recovery/prior-result reads before entering the signer. A key
    // check inside custody alone would not protect previously signed results.
    const { rows: [row] } = await pool.query('SELECT worker_address FROM sol_rewards.worker_approvals WHERE attempt_id=$1', [body.attemptId]);
    requireValue(row?.worker_address === workerAddress, 'PRIVATE_ATTEMPT_UNAVAILABLE');
    return signingResult(await signer[method]({ attemptId: body.attemptId, correlationId }), body.attemptId);
  } });
  return createPrivateServer({ token, log, routes: {
    'POST /v1/sign': route('signApproved'),
    'POST /v1/recover': route('recoverSigned'),
  } });
}

export function createWorkerSignerClient({ url, token, timeoutMs = 60000, fetchImpl = fetch }) {
  const origin = privateUrl(url); privateToken(token);
  requireValue(Number.isSafeInteger(timeoutMs) && timeoutMs >= 100 && timeoutMs <= 120000, 'PRIVATE_LIMIT_INVALID');
  const call = path => async ({ attemptId }) => {
    uuid(attemptId);
    const controller = new AbortController(), timer = setTimeout(() => controller.abort(), timeoutMs);
    let reader;
    try {
      const response = await fetchImpl(`${origin}${path}`, { method: 'POST', redirect: 'error', signal: controller.signal,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ attemptId }) });
      requireValue(response.ok && response.headers.get('content-type')?.split(';')[0] === 'application/json', 'PRIVATE_SIGNER_UNAVAILABLE');
      reader = response.body.getReader();
      let length = 0;
      const chunks = [];
      for (;;) {
        const { done, value } = await reader.read(); if (done) break;
        length += value.length; requireValue(length <= 4096, 'PRIVATE_SIGNER_RESPONSE_INVALID'); chunks.push(Buffer.from(value));
      }
      return signingResult(JSON.parse(Buffer.concat(chunks).toString('utf8')), attemptId);
    } catch {
      // Timeout/failure is ambiguous: callers keep the persisted attempt and
      // recover it. Never include the upstream body or authenticated URL.
      throw new RewardError('PRIVATE_SIGNER_UNAVAILABLE');
    } finally { clearTimeout(timer); controller.abort(); if (reader) await reader.cancel().catch(() => {}); }
  };
  return Object.freeze({ signApproved: call('/v1/sign'), recoverSigned: call('/v1/recover') });
}
