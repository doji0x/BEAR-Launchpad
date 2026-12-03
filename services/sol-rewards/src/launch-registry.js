import { createRequire } from 'node:module';
import { address, atomic, canonicalJson, exactKeys, hashValue, requireValue, sha256, signature as validSignature, uuid, RewardError } from '../../../base44/shared/solRewards/primitives.js';
import { validateLaunchIntent } from '../../../base44/shared/solRewards/launchIntent.js';
import { prepareAtomicLaunch, verifyWalletAuthorization } from './launch.js';
import { verifyFinalizedLaunch } from './lock-proof.js';
import { transaction } from './database.js';
import { appendAudit } from './journal.js';
const require = createRequire(import.meta.url);
const { PublicKey, AddressLookupTableAccount, VersionedTransaction, MessageV0 } = require('@solana/web3.js');

export const serializeLookupTables = tables => tables.map(table => ({ address: table.key.toBase58(), addresses: table.state.addresses.map(k => k.toBase58()),
  deactivationSlot: table.state.deactivationSlot.toString(), lastExtendedSlot: table.state.lastExtendedSlot, lastExtendedSlotStartIndex: table.state.lastExtendedSlotStartIndex }));
export const restoreLookupTables = snapshots => snapshots.map(s => new AddressLookupTableAccount({ key: new PublicKey(s.address), state: {
  authority: undefined, addresses: s.addresses.map(a => new PublicKey(a)), deactivationSlot: BigInt(s.deactivationSlot), lastExtendedSlot: s.lastExtendedSlot, lastExtendedSlotStartIndex: s.lastExtendedSlotStartIndex } }));

function approvalResult(row) {
  return { requestId: row.request_id, intent: row.intent, intentHash: row.intent_hash, policyHash: row.policy_hash, messageHash: row.message_hash,
    stage: row.stage, firstBuyDeferred: row.stage === 'create_lock' && row.intent.firstBuy !== null,
    transaction: new VersionedTransaction(MessageV0.deserialize(Buffer.from(row.message_base64, 'base64'))),
    lastValidBlockHeight: row.last_valid_block_height, simulationSlot: row.simulation_slot, simulationHash: row.simulation_hash, activationEnabled: false };
}
async function validateProof(proof, row) {
  exactKeys(proof, ['sourceMint','policyHash','intentHash','requestId','signature','messageHash','finalizedSlot','sharingConfig','observedSlot','deploymentHash','stateHash','graduated','sdkVersion','evidenceHash']);
  address(proof.sourceMint); address(proof.sharingConfig); validSignature(proof.signature); uuid(proof.requestId);
  for (const field of ['policyHash','intentHash','messageHash','deploymentHash','stateHash','evidenceHash']) hashValue(proof[field]);
  atomic(proof.finalizedSlot, { positive: true }); atomic(proof.observedSlot, { positive: true });
  requireValue(BigInt(proof.observedSlot) >= BigInt(proof.finalizedSlot) && typeof proof.graduated === 'boolean' && proof.sdkVersion === '4.1.0', 'INVALID_LOCK_PROOF');
  for (const [field, column] of [['sourceMint','source_mint'],['policyHash','policy_hash'],['intentHash','intent_hash'],['requestId','request_id'],['messageHash','message_hash'],['deploymentHash','deployment_hash']]) requireValue(proof[field] === row[column], 'LOCK_PROOF_APPROVAL_MISMATCH');
  const { evidenceHash, ...evidence } = proof;
  requireValue(await sha256(canonicalJson(evidence)) === evidenceHash, 'LOCK_EVIDENCE_HASH_MISMATCH');
}

// Internal service boundary. actorRef must come from authenticated server identity,
// and connection/pins/tables from deployment configuration, never an HTTP body.
// verifyLaunch injection is for controlled tests; the default performs real RPC proof.
export function createLaunchRegistry({ pool, connection, programPins, lookupAddresses, verifyLaunch = verifyFinalizedLaunch }) {
  const pins = structuredClone(programPins), addresses = [...lookupAddresses];
  async function readApproval(requestId) {
    const { rows: [row] } = await pool.query(`SELECT a.*,p.manifest FROM sol_rewards.launch_approvals a
      JOIN sol_rewards.policies p USING (policy_hash) WHERE request_id=$1`, [requestId]);
    return row;
  }
  return {
    async prepare({ intent, policy, challenge, signatureBytes, actorRef, correlationId = crypto.randomUUID() }) {
      uuid(correlationId); hashValue(actorRef);
      intent = structuredClone(intent); policy = structuredClone(policy); challenge = structuredClone(challenge);
      requireValue(signatureBytes instanceof Uint8Array && signatureBytes.length === 64, 'INVALID_WALLET_AUTHORIZATION');
      signatureBytes = Uint8Array.from(signatureBytes);
      const approval = await validateLaunchIntent(intent, policy);
      const authorization = await verifyWalletAuthorization(intent, policy, challenge, signatureBytes, actorRef);
      const prior = await readApproval(intent.requestId);
      if (prior) {
        requireValue(prior.intent_hash === approval.intentHash && prior.actor_ref === actorRef && prior.challenge_id === challenge.challengeId && prior.authorization_hash === authorization.authorizationHash, 'LAUNCH_APPROVAL_CONFLICT');
        requireValue(BigInt(await connection.getBlockHeight('finalized')) <= BigInt(prior.last_valid_block_height), 'LAUNCH_APPROVAL_EXPIRED');
        return approvalResult(prior);
      }
      const prepared = await prepareAtomicLaunch({ connection, intent, policy, lookupAddresses: addresses, programPins: pins });
      const row = await transaction(pool, async client => {
        const inserted = await client.query(`INSERT INTO sol_rewards.launch_approvals
          (request_id,cluster,source_mint,policy_hash,intent_hash,actor_ref,challenge_id,authorization_hash,intent,stage,message_base64,message_hash,deployment_hash,program_pins,lookup_tables,last_valid_block_height,simulation_slot,simulation_hash,challenge,authorization_signature)
          VALUES ($1,'mainnet-beta',$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19) ON CONFLICT DO NOTHING RETURNING *`,
        [intent.requestId, intent.sourceMint, approval.policyHash, approval.intentHash, actorRef, challenge.challengeId, authorization.authorizationHash, intent, prepared.stage,
          Buffer.from(prepared.transaction.message.serialize()).toString('base64'), prepared.messageHash, prepared.deploymentHash, JSON.stringify(pins), JSON.stringify(serializeLookupTables(prepared.lookupTables)),
          String(prepared.lastValidBlockHeight), String(prepared.simulationSlot), prepared.simulationHash, challenge, Buffer.from(signatureBytes).toString('base64')]);
        if (!inserted.rowCount) {
          const { rows: [existing] } = await client.query('SELECT * FROM sol_rewards.launch_approvals WHERE request_id=$1', [intent.requestId]);
          requireValue(existing && existing.intent_hash === approval.intentHash && existing.actor_ref === actorRef && existing.challenge_id === challenge.challengeId && existing.authorization_hash === authorization.authorizationHash, 'LAUNCH_APPROVAL_CONFLICT');
          return existing;
        }
        await appendAudit(client, `mainnet-beta:${intent.sourceMint}`, 'launch.approved', { sourceMint: intent.sourceMint, policyHash: approval.policyHash, requestId: intent.requestId, intentHash: approval.intentHash,
          messageHash: prepared.messageHash, deploymentHash: prepared.deploymentHash, simulationHash: prepared.simulationHash, slot: String(prepared.simulationSlot), stage: prepared.stage, actorRef }, { correlationId });
        return inserted.rows[0];
      });
      // Nothing is handed to custody or a wallet unless the evidence and outbox committed.
      return approvalResult(row);
    },

    async verifyAndRegister({ requestId, signature, correlationId = crypto.randomUUID() }) {
      uuid(requestId); uuid(correlationId); validSignature(signature);
      const row = await readApproval(requestId);
      if (!row) throw new RewardError('LAUNCH_APPROVAL_REQUIRED', 409);
      let proof;
      try {
        requireValue(await sha256(row.message_base64) === row.message_hash, 'APPROVAL_MESSAGE_CORRUPTED');
        // Recheck cryptographic authorization at the recorded acceptance time,
        // not the later reconciliation time when the challenge may have expired.
        const authorization = await verifyWalletAuthorization(row.intent, row.manifest, row.challenge, Buffer.from(row.authorization_signature, 'base64'), row.actor_ref, new Date(row.created_at).getTime());
        requireValue(authorization.authorizationHash === row.authorization_hash && authorization.intentHash === row.intent_hash, 'APPROVAL_AUTHORIZATION_CORRUPTED');
        proof = await verifyLaunch({ connection, intent: row.intent, policy: row.manifest, stage: row.stage, signature, messageHash: row.message_hash, lookupTables: restoreLookupTables(row.lookup_tables), programPins: row.program_pins });
        await validateProof(proof, row);
        requireValue(proof.signature === signature, 'LOCK_PROOF_SIGNATURE_MISMATCH');
      } catch (error) {
        await transaction(pool, client => appendAudit(client, `mainnet-beta:${row.source_mint}`, 'reward_lock.rejected', { sourceMint: row.source_mint, policyHash: row.policy_hash, requestId, reasonCode: 'LOCK_NOT_VERIFIED' }, { correlationId }));
        throw error;
      }
      return transaction(pool, async client => {
        await client.query('SELECT source_mint FROM sol_rewards.coin_state WHERE cluster=$1 AND source_mint=$2 FOR UPDATE', ['mainnet-beta', row.source_mint]);
        const { rows: [previous] } = await client.query('SELECT proof_id,signature FROM sol_rewards.launch_lock_proofs WHERE cluster=$1 AND source_mint=$2', ['mainnet-beta', row.source_mint]);
        if (previous) {
          requireValue(previous.signature === signature, 'LOCK_PROOF_CONFLICT');
          return { duplicate: true, proofId: previous.proof_id, sourceMint: row.source_mint, signature, activationEnabled: false };
        }
        const proofId = crypto.randomUUID();
        await client.query(`INSERT INTO sol_rewards.launch_lock_proofs
          (proof_id,cluster,source_mint,request_id,policy_hash,intent_hash,message_hash,deployment_hash,signature,finalized_slot,observed_slot,sharing_config,state_hash,evidence_hash,graduated,sdk_version)
          VALUES ($1,'mainnet-beta',$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
        [proofId, proof.sourceMint, requestId, proof.policyHash, proof.intentHash, proof.messageHash, proof.deploymentHash, signature, proof.finalizedSlot, proof.observedSlot, proof.sharingConfig, proof.stateHash, proof.evidenceHash, proof.graduated, proof.sdkVersion]);
        await client.query('UPDATE sol_rewards.coin_state SET lock_verified=true WHERE cluster=$1 AND source_mint=$2', ['mainnet-beta', row.source_mint]);
        await appendAudit(client, `mainnet-beta:${row.source_mint}`, 'reward_lock.verified', { sourceMint: row.source_mint, policyHash: row.policy_hash, requestId, signature, evidenceHash: proof.evidenceHash, stateHash: proof.stateHash, deploymentHash: proof.deploymentHash, slot: proof.observedSlot, sharingConfig: proof.sharingConfig }, { correlationId });
        return { duplicate: false, proofId, sourceMint: row.source_mint, signature, activationEnabled: false };
      });
    },
  };
}
