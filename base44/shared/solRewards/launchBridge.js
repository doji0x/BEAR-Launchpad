import { requireAdmin } from './admin.js';
import { canonicalJson,requireValue,RewardError,sha256 } from './primitives.js';
import { launchPublicCodes,validateLaunchRequest } from './launchContract.js';

async function boundedJson(stream,maximum) {
  requireValue(stream,'INVALID_FIELDS');
  const reader = stream.getReader(),chunks = []; let total = 0;
  try {
    for (;;) {
      const { value,done } = await reader.read(); if (done) break;
      total += value.length; requireValue(total <= maximum,'INVALID_FIELDS'); chunks.push(value);
    }
    const all = new Uint8Array(total); let offset = 0;
    for (const chunk of chunks) { all.set(chunk,offset); offset += chunk.length; }
    try { return JSON.parse(new TextDecoder('utf-8',{ fatal: true }).decode(all)); }
    catch { throw new RewardError('INVALID_FIELDS'); }
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}

export function createLaunchBridge({ createClient,readSecret,fetchImpl = fetch,log = () => {} }) {
  return async req => {
    const correlationId = crypto.randomUUID();
    const reply = (status,data) => Response.json(data,{ status,headers: { 'cache-control': 'no-store','x-content-type-options': 'nosniff' } });
    let action = 'denied',requestId = null;
    try {
      const { user,response } = await requireAdmin(createClient(req),{ route: 'solRewardsLaunch',correlationId,sink: line => log(JSON.parse(line)) });
      if (response) return response;
      requireValue(req.method === 'POST' && req.headers.get('content-type')?.split(';')[0].trim() === 'application/json' && !req.headers.has('content-encoding'),'INVALID_FIELDS');
      const request = validateLaunchRequest(await boundedJson(req.body,8192)); action = request.action; requestId = request.requestId ?? null;
      const endpoint = readSecret('SOL_REWARDS_LAUNCH_URL'),token = readSecret('SOL_REWARDS_LAUNCH_TOKEN'),appId = readSecret('BASE44_APP_ID');
      if ((!endpoint || !token || !appId) && action === 'options') return reply(200,{ launchEnabled: false,reason: 'The launch service is not configured.' });
      let url; try { url = new URL(endpoint); } catch { throw new RewardError('LAUNCH_GATEWAY_UNAVAILABLE'); }
      requireValue(url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash && url.pathname === '/' && /^[a-f0-9]{64}$/.test(token) && typeof appId === 'string' && appId.length > 0,'LAUNCH_GATEWAY_UNAVAILABLE');
      const actorRef = await sha256(canonicalJson({ domain: 'bullpad-base44-admin-v1',appId,userId: user.id }));
      const signal = AbortSignal.timeout(60000);
      const upstream = await fetchImpl(`${url.origin}/v1/launch`,{ method: 'POST',redirect: 'error',signal,
        headers: { authorization: `Bearer ${token}`,'content-type': 'application/json' },body: JSON.stringify({ actorRef,request }) });
      requireValue(upstream.ok && upstream.headers.get('content-type')?.includes('application/json'),'LAUNCH_GATEWAY_UNAVAILABLE');
      let data;
      try { data = await boundedJson(upstream.body,32768); }
      catch { throw new RewardError('LAUNCH_GATEWAY_UNAVAILABLE'); }
      if (data?.ok !== true) throw new RewardError(launchPublicCodes.has(data?.code) ? data.code : 'LAUNCH_GATEWAY_UNAVAILABLE');
      requireValue(data.result && typeof data.result === 'object' && !Array.isArray(data.result),'LAUNCH_GATEWAY_UNAVAILABLE');
      return reply(200,data.result);
    } catch (error) {
      const code = error instanceof RewardError && launchPublicCodes.has(error.code) ? error.code : 'LAUNCH_GATEWAY_UNAVAILABLE';
      return reply(code === 'LAUNCH_GATEWAY_UNAVAILABLE' ? 503 : 409,{ error: code,code,correlationId });
    } finally {
      try { log({ event: 'launch.bridge',correlationId,action,requestId }); } catch { /* bounded transport telemetry */ }
    }
  };
}
