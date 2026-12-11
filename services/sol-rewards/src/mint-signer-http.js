import { exactKeys,hashValue,requireValue,RewardError,signature,uuid } from '../../../base44/shared/solRewards/primitives.js';
import { createPrivateServer,privateToken,privateUrl } from './private-http.js';

function identity(body) { uuid(body.requestId); hashValue(body.actorRef); }
export function createMintSignerServer({ signer,token,allowSigning = false,log }) {
  requireValue(typeof allowSigning === 'boolean','INVALID_GATEWAY_CONFIG');
  return createPrivateServer({ token,log,routes: {
    'POST /v1/sign': { action: 'mint-sign',handle: (body,correlationId) => {
      exactKeys(body,['requestId','actorRef','walletTransactionBase64']); identity(body);
      requireValue(allowSigning,'MINT_SIGNING_DISABLED');
      return signer.signApproved({ ...body,correlationId });
    } },
    'POST /v1/resume': { action: 'mint-resume',handle: (body,correlationId) => {
      exactKeys(body,['requestId','actorRef']); identity(body);
      // When paused, the runtime supplies no vault key. Saved full transactions
      // remain recoverable; a new signature cannot be created.
      return signer.resumeApproved({ ...body,correlationId });
    } },
  } });
}
export function createMintSignerClient({ url,token,fetchImpl = fetch }) {
  const origin = privateUrl(url),credential = privateToken(token);
  async function call(action,body) {
    identity(body);
    try {
      const response = await fetchImpl(`${origin}/v1/${action}`,{ method: 'POST',redirect: 'error',signal: AbortSignal.timeout(45000),
        headers: { 'content-type': 'application/json',authorization: `Bearer ${credential}` },body: JSON.stringify(body) });
      requireValue(response.ok && response.body,'PRIVATE_SIGNER_UNAVAILABLE');
      const reader = response.body.getReader(),chunks = []; let length = 0;
      try { for (;;) { const { value,done } = await reader.read(); if (done) break; length += value.length; requireValue(length <= 4096,'PRIVATE_SIGNER_UNAVAILABLE'); chunks.push(Buffer.from(value)); } }
      finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
      const result = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      exactKeys(result,['requestId','sourceMint','messageHash','signature','transactionHash','activationEnabled']);
      requireValue(result.requestId === body.requestId && result.activationEnabled === false,'PRIVATE_SIGNER_UNAVAILABLE');
      signature(result.signature); hashValue(result.messageHash); hashValue(result.transactionHash);
      return result;
    } catch { throw new RewardError('PRIVATE_SIGNER_UNAVAILABLE',503); }
  }
  return {
    signApproved: ({ requestId,actorRef,walletTransactionBase64 }) => call('sign',{ requestId,actorRef,walletTransactionBase64 }),
    resumeApproved: ({ requestId,actorRef }) => call('resume',{ requestId,actorRef }),
  };
}
