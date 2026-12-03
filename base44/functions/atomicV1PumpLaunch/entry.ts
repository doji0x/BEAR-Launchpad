import { createClientFromRequest } from 'npm:@base44/sdk@0.8.49';
import { secrets } from 'base44:runtime';
import { assertMainnet } from '../../shared/mintWallet.ts';
import { confirmAtomicV1Launch, requestPattern } from '../../shared/atomicV1Launcher.ts';
import { gateLegacyLaunch } from '../../shared/solRewards/launchGate.js';
import { requireAdmin } from '../../shared/solRewards/admin.js';
import { auditEvent, emitOperationalEvent } from '../../shared/solRewards/audit.js';

export default async function(req) {
  const correlationId = crypto.randomUUID();
  try {
    const base44 = createClientFromRequest(req);
    const access = await requireAdmin(base44, { route: 'atomicV1PumpLaunch', correlationId });
    if (access.response) return access.response;
    const { user } = access;
    if (req.method !== 'POST') return Response.json({ error: 'Use POST.' }, { status: 405 });
    const text = await req.text();
    if (text.length > 24000) return Response.json({ error: 'Launch request is too large. Use a smaller image.' }, { status: 413 });
    let body;
    try { body = JSON.parse(text); } catch { return Response.json({ error: 'Invalid JSON.' }, { status: 400 }); }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return Response.json({ error: 'Invalid request.' }, { status: 400 });
    const blocked = gateLegacyLaunch('atomicV1PumpLaunch', body.action);
    if (blocked) return blocked;
    const rpcUrl = secrets.get('SOLANA_RPC_URL');
    await assertMainnet(rpcUrl);
    const entities = base44.entities;
    const publicLaunch = row => { const { signedTransactionBase64, messageBase64, submitTokenHash, ...safe } = row; return safe; };
    if (body.action === 'history') {
      const rows = await entities.AtomicV1Launch.filter({ created_by_id: user.id }, '-created_date', 20);
      return Response.json({ launches: rows.filter(row => !row.walletAddress).map(publicLaunch) });
    }
    if (body.action === 'confirm') {
      if (!requestPattern.test(String(body.requestId || ''))) return Response.json({ error: 'Invalid launch request.' }, { status: 400 });
      const [row] = await entities.AtomicV1Launch.filter({ requestId: body.requestId, created_by_id: user.id });
      if (!row || row.walletAddress) return Response.json({ error: 'Admin V1 launch not found.' }, { status: 404 });
      return Response.json({ launch: publicLaunch(await confirmAtomicV1Launch(entities, rpcUrl, row)) });
    }
    return Response.json({ error: 'Invalid status request.' }, { status: 400 });
  } catch {
    try { emitOperationalEvent(auditEvent('request.failed', { route: 'atomicV1PumpLaunch', reasonCode: 'INTERNAL_ERROR' }, { correlationId })); } catch { /* Fail closed. */ }
    return Response.json({ error: 'Unable to read launch status.', correlationId }, { status: 500 });
  }
}
