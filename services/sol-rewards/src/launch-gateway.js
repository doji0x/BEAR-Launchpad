import { canonicalJson, exactKeys, hashValue, requireValue, RewardError, uuid } from '../../../base44/shared/solRewards/primitives.js';
import { validatePolicy } from '../../../base44/shared/solRewards/policy.js';
import { validateLaunchIntent, walletIntentMessage } from '../../../base44/shared/solRewards/launchIntent.js';
import { launchPublicCodes, validateLaunchRequest } from '../../../base44/shared/solRewards/launchContract.js';
import { transaction } from './database.js';
import { appendAudit } from './journal.js';
import { createPrivateServer } from './private-http.js';

export function createLaunchGateway({ pool, reservations, signer, delivery, deploymentId, policyTemplate,
  computeUnits = 600000, priorityMicroLamports = '1000', allowCreation = false, allowSigning = false, allowBroadcast = false,
  quoteFirstBuy }) {
  uuid(deploymentId);
  for (const value of [allowCreation,allowSigning,allowBroadcast]) requireValue(typeof value === 'boolean','INVALID_GATEWAY_CONFIG');
  const template = structuredClone(policyTemplate);
  const enabled = () => requireValue(allowCreation,'LAUNCH_DISABLED');
  const deployment = actorRef => reservations.deploymentStatus({ deploymentId,policyTemplate: template,actorRef });
  async function owned(requestId,actorRef) {
    await reservations.get({ requestId,actorRef });
    const { rows: [row] } = await pool.query(`SELECT r.*,p.manifest,s.phase FROM sol_rewards.mint_reservations r
      JOIN sol_rewards.policies p USING(policy_hash) JOIN sol_rewards.mint_lifecycle s USING(source_mint) WHERE request_id=$1`,[requestId]);
    const binding = (await pool.query('SELECT 1 FROM sol_rewards.official_launch_bindings WHERE deployment_id=$1 AND source_mint=$2',[deploymentId,row?.manifest.officialMint])).rowCount;
    requireValue(row?.actor_ref === actorRef && binding === 1 &&
      canonicalJson({ ...row.manifest,officialMint: null }) === canonicalJson(template),'MINT_RESERVATION_NOT_FOUND');
    return row;
  }
  const projection = row => ({ requestId: row.request_id,sourceMint: row.source_mint,walletAddress: row.wallet_address,
    policyHash: row.policy_hash,policy: row.manifest,phase: row.phase,expiresAt: new Date(row.expires_at).toISOString() });
  async function status(requestId,actorRef) {
    const row = await owned(requestId,actorRef);
    const { rows: [signed] } = await pool.query('SELECT signature FROM sol_rewards.launch_signed_transactions WHERE request_id=$1',[requestId]);
    const { rows: [submission] } = await pool.query('SELECT outcome FROM sol_rewards.launch_submission_state WHERE request_id=$1',[requestId]);
    const { rows: [draft] } = await pool.query('SELECT intent FROM sol_rewards.launch_challenges WHERE request_id=$1',[requestId]);
    return { ...projection(row),signature: signed?.signature ?? null,outcome: submission?.outcome ?? null,
      official: row.source_mint === row.manifest.officialMint,...(draft ? { name: draft.intent.name,symbol: draft.intent.symbol,metadataUri: draft.intent.metadataUri,firstBuyLamports: draft.intent.firstBuy?.quoteLamports ?? '0' } : {}) };
  }
  return {
    async handle({ actorRef,request },correlationId = crypto.randomUUID()) {
      hashValue(actorRef); uuid(correlationId); request = structuredClone(request); validateLaunchRequest(request);
      const { action,requestId } = request;
      if (action === 'options') return { ...(await deployment(actorRef)),launchEnabled: allowCreation && allowSigning && allowBroadcast,
        policyTemplate: structuredClone(template),computeUnits,priorityMicroLamports };
      if (action === 'history') {
        const rows = (await pool.query(`SELECT r.request_id FROM sol_rewards.mint_reservations r JOIN sol_rewards.policies p USING(policy_hash) JOIN sol_rewards.mint_lifecycle s USING(source_mint)
          WHERE r.actor_ref=$1 AND r.wallet_address=$2 AND (p.manifest-'officialMint')=($3::jsonb-'officialMint')
          AND EXISTS(SELECT 1 FROM sol_rewards.official_launch_bindings b WHERE b.deployment_id=$4 AND b.source_mint=p.manifest->>'officialMint')
          ORDER BY (s.phase NOT IN ('finalized','retired')) DESC,r.created_at DESC,r.request_id LIMIT 25`,[actorRef,request.walletAddress,template,deploymentId])).rows;
        return { attempts: await Promise.all(rows.map(async row => {
          const { policy: _policy,...publicStatus } = await status(row.request_id,actorRef); return publicStatus;
        })) };
      }
      if (action === 'reserve') {
        enabled(); requireValue(allowSigning && allowBroadcast,'LAUNCH_DISABLED');
        const reserved = await reservations.reserveForDeployment({ ...request,actorRef,deploymentId,policyTemplate: template,correlationId });
        return { ...reserved,policy: (await owned(requestId,actorRef)).manifest };
      }
      const row = await owned(requestId,actorRef);
      if (action === 'status') {
        if (['signed','quarantined'].includes(row.phase)) await delivery.reconcile({ requestId,correlationId });
        return status(requestId,actorRef);
      }
      if (action === 'retire') return reservations.retireUnsent({ requestId,actorRef,correlationId });
      if (action === 'resume') {
        if (row.phase === 'signing') { requireValue(allowSigning,'LAUNCH_SIGNING_DISABLED'); await signer.resumeApproved({ requestId,actorRef,correlationId }); }
        if (allowBroadcast) await delivery.dispatchOne({ requestId,correlationId });
        else await delivery.reconcile({ requestId,correlationId });
        return status(requestId,actorRef);
      }
      enabled();
      if (action === 'submit') {
        requireValue(allowSigning,'LAUNCH_SIGNING_DISABLED');
        requireValue(allowBroadcast,'LAUNCH_BROADCAST_DISABLED');
        await signer.signApproved({ requestId,actorRef,walletTransactionBase64: request.walletTransactionBase64,correlationId });
        await delivery.dispatchOne({ requestId,correlationId });
        return status(requestId,actorRef);
      }
      requireValue(['reserved','prepared'].includes(row.phase),'MINT_RESERVATION_MISMATCH');
      requireValue(Date.now() < new Date(row.expires_at).getTime(),'MINT_RESERVATION_EXPIRED');
      if (action === 'challenge') {
        const { rows: [prior] } = await pool.query('SELECT * FROM sol_rewards.launch_challenges WHERE request_id=$1',[requestId]);
        const matches = saved => ['name','symbol','metadataUri'].every(field => saved.intent[field] === request[field]) && (saved.intent.firstBuy?.quoteLamports ?? '0') === request.firstBuyLamports;
        if (prior) {
          requireValue(matches(prior),'LAUNCH_CHALLENGE_CONFLICT');
          requireValue(Date.now() < prior.challenge.expiresAt,'LAUNCH_CHALLENGE_EXPIRED');
          return { intent: prior.intent,policy: row.manifest,challenge: prior.challenge,message: await walletIntentMessage(prior.intent,row.manifest,prior.challenge) };
        }
        let firstBuy = null;
        if (request.firstBuyLamports !== '0') {
          requireValue(BigInt(request.firstBuyLamports) <= BigInt(row.manifest.maximumCycleSpendLamports),'FIRST_BUY_CAP_EXCEEDED');
          requireValue(typeof quoteFirstBuy === 'function','FIRST_BUY_UNAVAILABLE');
          firstBuy = await quoteFirstBuy({ quoteLamports: request.firstBuyLamports,policy: row.manifest });
          requireValue(firstBuy?.quoteLamports === request.firstBuyLamports,'FIRST_BUY_UNAVAILABLE');
        }
        const intent = { requestId,sourceMint: row.source_mint,walletAddress: row.wallet_address,policyHash: row.policy_hash,
          name: request.name,symbol: request.symbol,metadataUri: request.metadataUri,firstBuy,computeUnits,priorityMicroLamports };
        const { intentHash } = await validateLaunchIntent(intent,row.manifest);
        const issuedAt = Date.now(),challenge = { challengeId: crypto.randomUUID(),actorRef,issuedAt,expiresAt: Math.min(issuedAt+300000,new Date(row.expires_at).getTime()) };
        const saved = await transaction(pool, async client => {
          const inserted = await client.query('INSERT INTO sol_rewards.launch_challenges(request_id,challenge_id,intent_hash,intent,challenge) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING RETURNING *',[requestId,challenge.challengeId,intentHash,intent,challenge]);
          const saved = inserted.rows[0] ?? (await client.query('SELECT * FROM sol_rewards.launch_challenges WHERE request_id=$1',[requestId])).rows[0];
          requireValue(matches(saved),'LAUNCH_CHALLENGE_CONFLICT');
          if (inserted.rowCount) await appendAudit(client,`mainnet-beta:${row.source_mint}`,'launch.challenged',{ sourceMint: row.source_mint,policyHash: row.policy_hash,requestId,actorRef,challengeId: challenge.challengeId,intentHash },{ correlationId });
          return saved;
        });
        return { intent: saved.intent,policy: row.manifest,challenge: saved.challenge,message: await walletIntentMessage(saved.intent,row.manifest,saved.challenge) };
      }
      const { rows: [saved] } = await pool.query('SELECT * FROM sol_rewards.launch_challenges WHERE request_id=$1',[requestId]);
      requireValue(saved && Date.now() < saved.challenge.expiresAt,'LAUNCH_CHALLENGE_EXPIRED');
      const signatureBytes = Buffer.from(request.authorizationSignature,'base64');
      requireValue(signatureBytes.length === 64 && signatureBytes.toString('base64') === request.authorizationSignature,'INVALID_WALLET_AUTHORIZATION');
      const prepared = await reservations.prepare({ intent: saved.intent,policy: row.manifest,challenge: saved.challenge,signatureBytes,actorRef,correlationId });
      // Do not silently omit an initial purchase chosen by the admin. The current
      // UI permits choosing zero, or requires the buy to fit the atomic message.
      requireValue(!prepared.firstBuyDeferred,'FIRST_BUY_REQUIRES_SEPARATE_APPROVAL');
      const { policy } = await validatePolicy(row.manifest,{ requireReady: true });
      const { transaction: tx,...publicPrepared } = prepared;
      return { ...publicPrepared,transactionBase64: Buffer.from(tx.serialize()).toString('base64'),policy,challenge: saved.challenge };
    },
  };
}

export function createLaunchGatewayServer({ gateway,token,log }) {
  return createPrivateServer({ token,log,maximumBodyBytes: 8192,routes: {
    'POST /v1/launch': { action: 'launch',handle: async (body,correlationId) => {
      exactKeys(body,['actorRef','request']);
      try { return { ok: true,result: await gateway.handle(body,correlationId) }; }
      catch (error) {
        const code = error instanceof RewardError && launchPublicCodes.has(error.code) ? error.code : 'LAUNCH_GATEWAY_UNAVAILABLE';
        const id = body.request?.requestId;
        try { log?.({ event: 'launch.gateway_rejected',correlationId,code,requestId: typeof id === 'string' && /^[a-f0-9-]{36}$/.test(id) ? id : null }); } catch { /* transport telemetry */ }
        return { ok: false,code,correlationId };
      }
    } },
  } });
}
