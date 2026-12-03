import { createClientFromRequest } from 'npm:@base44/sdk@0.8.48';
import { secrets } from 'base44:runtime';
import { requireAdmin } from '../../shared/solRewards/admin.js';
import { auditEvent, emitOperationalEvent } from '../../shared/solRewards/audit.js';
import { gateLegacyLaunch } from '../../shared/solRewards/launchGate.js';
import { assertMainnet, rpcRequest } from '../../shared/mintWallet.ts';
import { isLaunched } from '../../shared/pumpLaunch.ts';
import { checkPublicLaunch, publicAttempt } from '../../shared/publicLaunchAttempts.ts';

const addressPattern = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const signaturePattern = /^[1-9A-HJ-NP-Za-km-z]{64,88}$/;
const requestIdPattern = /^[0-9a-f-]{36}$/i;

// Historical status only; no preparation, signing, submission or reward changes.
export default async function(req: Request): Promise<Response> {
  const correlationId = crypto.randomUUID();
  try {
    if (req.method !== 'POST') return Response.json({ error: 'Use POST.' }, { status: 405 });
    const base44 = createClientFromRequest(req);
    const access = await requireAdmin(base44, { correlationId });
    if (access.response) return access.response;
    const text = await req.text();
    if (text.length > 24000) return Response.json({ error: 'Launch request is too large.' }, { status: 413 });
    let body;
    try { body = JSON.parse(text); }
    catch { return Response.json({ error: 'Invalid JSON request.', correlationId }, { status: 400 }); }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return Response.json({ error: 'Invalid request.', correlationId }, { status: 400 });
    const blocked = gateLegacyLaunch('publicPumpLaunch', body.action);
    if (blocked) return blocked;
    if (body.network !== 'mainnet-beta') return Response.json({ error: 'pump.fun launches are available on mainnet only. Switch the network to Mainnet.' }, { status: 400 });
    const rpcUrl = secrets.get('SOLANA_RPC_URL');
    await assertMainnet(rpcUrl);
    if (body.action === 'check' || body.action === 'checkNormal') return Response.json(await checkPublicLaunch(base44, rpcUrl, body));
    if (body.action === 'resume') {
      const walletAddress = String(body.walletAddress || '').trim();
      if (!addressPattern.test(walletAddress)) return Response.json({ error: 'Invalid wallet address.' }, { status: 400 });
      const records = await base44.asServiceRole.entities.PublicLaunchAttempt.filter({ walletAddress, status: { $ne: 'confirmed' } }, '-created_date', 100);
      return Response.json({ attempts: records.map(publicAttempt) });
    }
    if (body.action === 'confirmSharing') {
      const signature = String(body.signature || '');
      if (!signaturePattern.test(signature)) return Response.json({ error: 'Invalid reward confirmation.' }, { status: 400 });
      const state = (await rpcRequest(rpcUrl, 'getSignatureStatuses', [[signature], { searchTransactionHistory: true }])).value[0];
      return Response.json({ status: state?.err ? 'failed' : ['confirmed', 'finalized'].includes(state?.confirmationStatus) ? 'confirmed' : 'pending' });
    }
    if (body.action === 'confirm') {
      const requestId = String(body.requestId || ''), walletAddress = String(body.walletAddress || '');
      if (!requestIdPattern.test(requestId) || !addressPattern.test(walletAddress)) return Response.json({ error: 'Invalid launch confirmation.' }, { status: 400 });
      const attempts = base44.asServiceRole.entities.PublicLaunchAttempt;
      const [attempt] = await attempts.filter({ requestId, walletAddress });
      if (!attempt || !signaturePattern.test(attempt.signature || '')) return Response.json({ error: 'Saved submitted launch not found.' }, { status: 404 });
      // Caller-provided mint/signature cannot relabel an unrelated saved launch.
      const state = (await rpcRequest(rpcUrl, 'getSignatureStatuses', [[attempt.signature], { searchTransactionHistory: true }])).value[0];
      const launched = await isLaunched(rpcUrl, attempt.coinMint, attempt.bondingCurve);
      const status = state?.err ? 'failed' : launched ? 'confirmed' : 'pending';
      if (status !== 'pending') await attempts.update(attempt.id, { status, checkedAt: new Date().toISOString() });
      return Response.json({ status, error: state?.err ? 'Transaction failed.' : '', rewardLockVerified: false });
    }
    return Response.json({ error: 'Invalid status request.' }, { status: 400 });
  } catch {
    try { emitOperationalEvent(auditEvent('request.failed', { route: 'publicPumpLaunch', reasonCode: 'INTERNAL_ERROR' }, { correlationId })); } catch { /* Optional telemetry; request still fails. */ }
    return Response.json({ error: 'Unable to process the launch request.', correlationId }, { status: 500 });
  }
}
