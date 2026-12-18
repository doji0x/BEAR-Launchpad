import { createClientFromRequest } from 'npm:@base44/sdk@0.8.67';
import { secrets } from 'base44:runtime';
import { hostedRewardAction } from '../../shared/solRewards/hostedController.js';
import { hostedRuntime } from '../../shared/solRewards/hostedRuntime.ts';
import { requireAdmin } from '../../shared/solRewards/admin.js';

export default async function(req: Request): Promise<Response> {
  let runtime;
  const correlationId = crypto.randomUUID();
  try {
    if (req.method !== 'POST') return Response.json({ error: 'Use POST.' }, { status: 405 });
    const base44 = createClientFromRequest(req);
    const access = await requireAdmin(base44, { route: 'solRewards', correlationId });
    if (access.response) return access.response;
    const text = await req.text();
    if (text.length > 8192) return Response.json({ error: 'Request too large.' }, { status: 413 });
    let body;
    try { body = JSON.parse(text); } catch { return Response.json({ error: 'Invalid request.' }, { status: 400 }); }
    if (!body || typeof body.action !== 'string') return Response.json({ error: 'Invalid request.' }, { status: 400 });
    if (!['status', 'configure', 'register', 'setEnabled', 'run'].includes(body.action) ||
      body.action === 'setEnabled' && typeof body.enabled !== 'boolean') return Response.json({ error: 'Invalid action.' }, { status: 400 });
    // Status and pause remain available even when RPC credentials or custody fail.
    if (body.action !== 'status' && !(body.action === 'setEnabled' && body.enabled === false)) runtime = hostedRuntime(name => secrets.get(name));
    const result = await hostedRewardAction({ db: base44.asServiceRole.entities, runtime, body });
    console.info(JSON.stringify({ event: 'rewards.admin', correlationId, action: body.action }));
    return Response.json(result, { headers: { 'cache-control': 'no-store' } });
  } catch (error) {
    const code = typeof error?.code === 'string' && /^[A-Z_]{3,80}$/.test(error.code) ? error.code : 'REWARD_SERVICE_UNAVAILABLE';
    console.error(JSON.stringify({ event: 'rewards.denied', correlationId, code }));
    return Response.json({ error: code, code, correlationId }, { status: 409 });
  } finally { runtime?.dispose(); }
}
