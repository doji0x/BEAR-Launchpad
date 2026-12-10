import { createClientFromRequest } from 'npm:@base44/sdk@0.8.48';
import { secrets } from 'base44:runtime';
import { assertMainnet } from '../../shared/mintWallet.ts';
import { settleAttempt } from '../../shared/pumpLaunch.ts';
import { requireAdmin } from '../../shared/solRewards/admin.js';
import { gateLegacyLaunch } from '../../shared/solRewards/launchGate.js';
import { auditEvent, emitOperationalEvent } from '../../shared/solRewards/audit.js';

// Historical status reconciliation only. This handler has no signing capability.
export default async function(req: Request): Promise<Response> {
  const correlationId = crypto.randomUUID();
  try {
    if (req.method !== 'POST') return Response.json({ error: 'Use POST.' }, { status: 405 });
    const base44 = createClientFromRequest(req);
    const access = await requireAdmin(base44, { route: 'launchPumpCoin', correlationId });
    if (access.response) return access.response;
    const text = await req.text();
    if (text.length > 24000) return Response.json({ error: 'Request too large.' }, { status: 413 });
    let body;
    try { body = JSON.parse(text); } catch { return Response.json({ error: 'Invalid JSON.' }, { status: 400 }); }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return Response.json({ error: 'Invalid request.' }, { status: 400 });
    const blocked = gateLegacyLaunch('launchPumpCoin', body.action);
    if (blocked) return blocked;
    const attempts = base44.entities.LaunchAttempt;
    if (body.action === 'history') return Response.json({ attempts: await attempts.filter({ created_by_id: access.user.id }, '-created_date', 20) });
    if (typeof body.requestId !== 'string' || !/^[0-9a-f-]{36}$/i.test(body.requestId)) return Response.json({ error: 'Invalid request ID.' }, { status: 400 });
    const [row] = await attempts.filter({ requestId: body.requestId, created_by_id: access.user.id });
    if (!row) return Response.json({ error: 'Launch not found.' }, { status: 404 });
    const rpcUrl = secrets.get('SOLANA_RPC_URL');
    await assertMainnet(rpcUrl);
    return Response.json({ attempt: await attempts.update(row.id, { ...await settleAttempt(rpcUrl, row), checkedAt: new Date().toISOString() }) });
  } catch {
    try { emitOperationalEvent(auditEvent('request.failed', { route: 'launchPumpCoin', reasonCode: 'INTERNAL_ERROR' }, { correlationId })); } catch { /* Fail closed even without telemetry. */ }
    return Response.json({ error: 'Unable to read launch status.', correlationId }, { status: 500 });
  }
}
