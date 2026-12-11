import { address, hashValue, requireValue, RewardError, uuid } from '../../../base44/shared/solRewards/primitives.js';
import { validatePolicy } from '../../../base44/shared/solRewards/policy.js';
import { validateLaunchIntent } from '../../../base44/shared/solRewards/launchIntent.js';
import { validateMintDescriptor } from './mint-vault.js';
import { transaction } from './database.js';
import { appendAudit } from './journal.js';

export function createInventoryRegistrar({ pool }) {
  return async function register(descriptor, { correlationId = crypto.randomUUID() } = {}) {
    descriptor = structuredClone(descriptor); validateMintDescriptor(descriptor); uuid(correlationId);
    return transaction(pool, async client => {
      const inserted = await client.query(`INSERT INTO sol_rewards.mint_inventory(source_mint,key_handle,envelope_hash)
        VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING source_mint`, [descriptor.sourceMint,descriptor.keyHandle,descriptor.envelopeHash]);
      if (!inserted.rowCount) {
        const { rows: [prior] } = await client.query('SELECT key_handle,envelope_hash FROM sol_rewards.mint_inventory WHERE source_mint=$1', [descriptor.sourceMint]);
        requireValue(prior?.key_handle === descriptor.keyHandle && prior.envelope_hash === descriptor.envelopeHash, 'MINT_INVENTORY_CONFLICT');
        return { sourceMint: descriptor.sourceMint, duplicate: true };
      }
      await client.query('INSERT INTO sol_rewards.mint_lifecycle(source_mint) VALUES ($1)', [descriptor.sourceMint]);
      await appendAudit(client, `mainnet-beta:${descriptor.sourceMint}`, 'mint.inventory_added', { sourceMint: descriptor.sourceMint, envelopeHash: descriptor.envelopeHash }, { correlationId });
      return { sourceMint: descriptor.sourceMint, duplicate: false };
    });
  };
}

// Internal service: actorRef is obtained from authenticated server-side admin
// identity, never a browser body. Wallet ownership is proven before preparation.
export function createMintReservations({ pool, registry, maximumOutstanding = 2, maximumDaily = 20, reservationMilliseconds = 900000 }) {
  requireValue(Number.isInteger(maximumOutstanding) && maximumOutstanding > 0 && maximumOutstanding <= 10 && Number.isInteger(maximumDaily) && maximumDaily >= maximumOutstanding && maximumDaily <= 100 && Number.isInteger(reservationMilliseconds) && reservationMilliseconds >= 60000 && reservationMilliseconds <= 900000, 'INVALID_RESERVATION_LIMIT');
  const projection = row => ({ requestId: row.request_id, sourceMint: row.source_mint, walletAddress: row.wallet_address, policyHash: row.policy_hash,
    phase: row.phase, expiresAt: new Date(row.expires_at).toISOString(), activationEnabled: false });
  async function read(requestId, client = pool) {
    return (await client.query(`SELECT r.*,s.phase FROM sol_rewards.mint_reservations r JOIN sol_rewards.mint_lifecycle s USING(source_mint) WHERE request_id=$1`, [requestId])).rows[0];
  }
  async function allocate(client, { requestId, actorRef, walletAddress, correlationId }, resolvePolicy) {
        // Serialize an actor's quota checks as well as each mint allocation.
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`mint-reservation:${actorRef}`]);
        const prior = await read(requestId, client);
        let validated = prior ? await resolvePolicy(prior.source_mint) : null;
        if (prior) {
          requireValue(prior.actor_ref === actorRef && prior.wallet_address === walletAddress && prior.policy_hash === validated.policyHash, 'MINT_RESERVATION_CONFLICT');
          return projection(prior);
        }
        const { rows: [limits] } = await client.query(`SELECT count(*) FILTER (WHERE s.phase NOT IN ('finalized','retired'))::int AS outstanding,
          count(*) FILTER (WHERE r.created_at>clock_timestamp()-interval '24 hours')::int AS daily
          FROM sol_rewards.mint_reservations r JOIN sol_rewards.mint_lifecycle s USING(source_mint) WHERE actor_ref=$1`, [actorRef]);
        requireValue(limits.outstanding < maximumOutstanding && limits.daily < maximumDaily, 'MINT_RESERVATION_LIMIT');
        const { rows: [entry] } = await client.query(`SELECT s.source_mint FROM sol_rewards.mint_lifecycle s
          WHERE s.phase='available' ORDER BY s.source_mint FOR UPDATE OF s SKIP LOCKED LIMIT 1`);
        if (!entry) throw new RewardError('BULL_INVENTORY_EMPTY', 409);
        const sourceMint = entry.source_mint;
        validated = await resolvePolicy(sourceMint);
        const policyHash = validated.policyHash;
        await client.query('INSERT INTO sol_rewards.policies(policy_hash,manifest) VALUES($1,$2) ON CONFLICT DO NOTHING', [policyHash,validated.policy]);
        await client.query("INSERT INTO sol_rewards.coins(cluster,source_mint,policy_hash) VALUES('mainnet-beta',$1,$2)", [sourceMint,policyHash]);
        await client.query("INSERT INTO sol_rewards.coin_state(cluster,source_mint) VALUES('mainnet-beta',$1)", [sourceMint]);
        await client.query(`INSERT INTO sol_rewards.mint_reservations(request_id,source_mint,actor_ref,wallet_address,policy_hash,expires_at)
          VALUES($1,$2,$3,$4,$5,clock_timestamp()+($6::int*interval '1 millisecond'))`, [requestId,sourceMint,actorRef,walletAddress,policyHash,reservationMilliseconds]);
        await client.query("UPDATE sol_rewards.mint_lifecycle SET phase='reserved' WHERE source_mint=$1", [sourceMint]);
        await appendAudit(client, `mainnet-beta:${sourceMint}`, 'policy.registered', { sourceMint,policyHash }, { correlationId });
        await appendAudit(client, `mainnet-beta:${sourceMint}`, 'mint.reserved', { sourceMint,policyHash,requestId,actorRef }, { correlationId });
        return projection(await read(requestId, client));
  }
  function identity({ requestId, actorRef, walletAddress, correlationId }) {
    uuid(requestId); uuid(correlationId); hashValue(actorRef); address(walletAddress);
  }
  async function activeOfficial(client, deploymentId) {
    return (await client.query(`SELECT b.*,s.phase,p.manifest,r.actor_ref,
      EXISTS(SELECT 1 FROM sol_rewards.launch_lock_proofs l WHERE l.request_id=b.request_id AND l.source_mint=b.source_mint AND l.policy_hash=b.policy_hash) AS verified
      FROM sol_rewards.official_launch_bindings b JOIN sol_rewards.mint_lifecycle s USING(source_mint)
      JOIN sol_rewards.mint_reservations r USING(request_id) JOIN sol_rewards.policies p ON p.policy_hash=b.policy_hash
      WHERE b.deployment_id=$1 AND s.phase<>'retired'`, [deploymentId])).rows[0];
  }
  async function template(policyTemplate) {
    const checked = await validatePolicy(structuredClone(policyTemplate));
    requireValue(checked.missing.length === 1 && checked.missing[0] === 'officialMint', 'BOOTSTRAP_TEMPLATE_REQUIRED');
    return checked;
  }
  return {
    async reserve({ requestId, actorRef, walletAddress, policy, correlationId = crypto.randomUUID() }) {
      const args = { requestId, actorRef, walletAddress, correlationId }; identity(args);
      const validated = await validatePolicy(structuredClone(policy), { requireReady: true });
      return transaction(pool, client => allocate(client, args, async () => validated));
    },
    // Trusted deployment configuration only. Both bootstrap and ordinary launches
    // share this lock; browser callers can supply neither the template nor target.
    async reserveForDeployment({ requestId, actorRef, walletAddress, deploymentId, policyTemplate, official, correlationId = crypto.randomUUID() }) {
      const args = { requestId, actorRef, walletAddress, correlationId }; identity(args); uuid(deploymentId);
      requireValue(typeof official === 'boolean', 'INVALID_BOOTSTRAP_MODE');
      const checked = await template(policyTemplate);
      return transaction(pool, async client => {
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`launch-deployment:${deploymentId}`]);
        await client.query('INSERT INTO sol_rewards.launch_deployments(deployment_id,template_hash,template) VALUES($1,$2,$3) ON CONFLICT DO NOTHING', [deploymentId, checked.policyHash, checked.policy]);
        const { rows: [deployment] } = await client.query('SELECT template_hash FROM sol_rewards.launch_deployments WHERE deployment_id=$1', [deploymentId]);
        requireValue(deployment.template_hash === checked.policyHash, 'DEPLOYMENT_POLICY_CHANGED');
        const binding = await activeOfficial(client, deploymentId);
        const previous = await read(requestId, client);
        if (official) {
          requireValue(!binding || binding.request_id === requestId, 'OFFICIAL_LAUNCH_IN_PROGRESS');
          requireValue(!previous || binding?.request_id === requestId, 'MINT_RESERVATION_CONFLICT');
        } else {
          requireValue(binding?.verified && binding.phase === 'finalized', 'OFFICIAL_LAUNCH_NOT_FINALIZED');
          requireValue(binding.request_id !== requestId, 'MINT_RESERVATION_CONFLICT');
        }
        const reserved = await allocate(client, args, sourceMint => validatePolicy({ ...checked.policy, officialMint: official ? sourceMint : binding.source_mint }, { requireReady: true }));
        if (official && !binding) {
          await client.query('INSERT INTO sol_rewards.official_launch_bindings(deployment_id,request_id,source_mint,policy_hash) VALUES($1,$2,$3,$4)', [deploymentId,requestId,reserved.sourceMint,reserved.policyHash]);
          await appendAudit(client, `mainnet-beta:${reserved.sourceMint}`, 'launch.official_reserved', { sourceMint: reserved.sourceMint, policyHash: reserved.policyHash, requestId, actorRef, deploymentId, templateHash: checked.policyHash }, { correlationId });
        }
        return { ...reserved, officialMint: official ? reserved.sourceMint : binding.source_mint, official };
      });
    },
    async deploymentStatus({ deploymentId, policyTemplate, actorRef }) {
      uuid(deploymentId); hashValue(actorRef);
      const checked = await template(policyTemplate);
      const { rows: [deployment] } = await pool.query('SELECT template_hash FROM sol_rewards.launch_deployments WHERE deployment_id=$1', [deploymentId]);
      requireValue(!deployment || deployment.template_hash === checked.policyHash, 'DEPLOYMENT_POLICY_CHANGED');
      const binding = await activeOfficial(pool, deploymentId);
      return { deploymentId, templateHash: checked.policyHash, officialMint: binding?.source_mint ?? null,
        officialReady: Boolean(binding?.verified && binding.phase === 'finalized'),
        officialRequestId: binding?.actor_ref === actorRef ? binding.request_id : null,
        officialPhase: binding?.phase ?? null };
    },
    async get({ requestId, actorRef }) {
      uuid(requestId); hashValue(actorRef);
      const row = await read(requestId);
      requireValue(row?.actor_ref === actorRef, 'MINT_RESERVATION_NOT_FOUND');
      return projection(row);
    },
    async prepare(args) {
      args = structuredClone(args);
      requireValue(typeof registry?.prepare === 'function', 'LAUNCH_REGISTRY_REQUIRED');
      const { intent, policy, actorRef } = args;
      await validateLaunchIntent(intent,policy); hashValue(actorRef);
      const row = await read(intent.requestId);
      requireValue(row?.actor_ref === actorRef && row.source_mint === intent.sourceMint && row.wallet_address === intent.walletAddress && row.policy_hash === intent.policyHash && ['reserved','prepared'].includes(row.phase), 'MINT_RESERVATION_MISMATCH');
      requireValue(Date.now() < new Date(row.expires_at).getTime(), 'MINT_RESERVATION_EXPIRED');
      const prepared = await registry.prepare(args);
      await transaction(pool, async client => {
        const { rows: [state] } = await client.query('SELECT phase FROM sol_rewards.mint_lifecycle WHERE source_mint=$1 FOR UPDATE', [row.source_mint]);
        requireValue(['reserved','prepared'].includes(state.phase), 'MINT_RESERVATION_MISMATCH');
        if (state.phase === 'reserved') {
          await client.query("UPDATE sol_rewards.mint_lifecycle SET phase='prepared' WHERE source_mint=$1", [row.source_mint]);
          await appendAudit(client, `mainnet-beta:${row.source_mint}`, 'mint.prepared', { sourceMint: row.source_mint, policyHash: row.policy_hash, requestId: row.request_id, messageHash: prepared.messageHash }, { correlationId: args.correlationId ?? crypto.randomUUID() });
        }
      });
      return prepared;
    },
    async quarantine({ requestId, actorRef, reasonCode, correlationId = crypto.randomUUID() }) {
      uuid(requestId); hashValue(actorRef); uuid(correlationId);
      requireValue(['RESERVATION_EXPIRED','MINT_UNUSABLE'].includes(reasonCode), 'INVALID_REASON');
      return transaction(pool, async client => {
        const { rows: [row] } = await client.query(`SELECT r.*,s.phase FROM sol_rewards.mint_reservations r JOIN sol_rewards.mint_lifecycle s USING(source_mint) WHERE request_id=$1 FOR UPDATE OF s`, [requestId]);
        requireValue(row?.actor_ref === actorRef && ['reserved','prepared','quarantined'].includes(row.phase), 'MINT_RESERVATION_MISMATCH');
        if (row.phase !== 'quarantined') {
          requireValue(reasonCode !== 'RESERVATION_EXPIRED' || Date.now() >= new Date(row.expires_at).getTime(), 'RESERVATION_NOT_EXPIRED');
          await client.query("UPDATE sol_rewards.mint_lifecycle SET phase='quarantined' WHERE source_mint=$1", [row.source_mint]);
          await appendAudit(client, `mainnet-beta:${row.source_mint}`, 'mint.quarantined', { sourceMint: row.source_mint,policyHash: row.policy_hash,requestId,reasonCode }, { correlationId });
        }
        return { requestId, sourceMint: row.source_mint, phase: 'quarantined', activationEnabled: false };
      });
    },
    async retireUnsent({ requestId,actorRef,correlationId = crypto.randomUUID() }) {
      uuid(requestId); hashValue(actorRef); uuid(correlationId);
      return transaction(pool,async client => {
        const { rows: [row] } = await client.query(`SELECT r.*,s.phase FROM sol_rewards.mint_reservations r JOIN sol_rewards.mint_lifecycle s USING(source_mint)
          WHERE request_id=$1 FOR UPDATE OF s`,[requestId]);
        requireValue(row?.actor_ref === actorRef && ['reserved','prepared','quarantined','retired'].includes(row.phase),'MINT_RETIREMENT_NOT_AVAILABLE');
        // The immutable signing-intent table is committed before any key access.
        // Holding the lifecycle row lock prevents signing/retirement races.
        requireValue(!(await client.query('SELECT source_mint FROM sol_rewards.mint_signing_intents WHERE source_mint=$1',[row.source_mint])).rowCount,'SIGNED_MINT_RECONCILIATION_REQUIRED');
        if (row.phase !== 'retired') {
          await client.query("UPDATE sol_rewards.mint_lifecycle SET phase='retired' WHERE source_mint=$1",[row.source_mint]);
          await appendAudit(client,`mainnet-beta:${row.source_mint}`,'mint.retired',{ sourceMint: row.source_mint,policyHash: row.policy_hash,requestId,actorRef },{ correlationId });
        }
        return { requestId,sourceMint: row.source_mint,phase: 'retired',activationEnabled: false };
      });
    },
  };
}
