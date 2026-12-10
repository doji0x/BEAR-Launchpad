import bs58 from 'bs58';
import { createInventoryRegistrar, createMintReservations } from '../src/mint-inventory.js';
import { assertProgramSnapshot } from '../src/program-pins.js';
import { validateLaunchIntent } from '../../../base44/shared/solRewards/launchIntent.js';
import { key } from './launch-fixtures.js';
import { pump } from '../src/pump-adapter.js';
// Synthetic approved-launch setup only. Every reward and cash binding below
// still runs the production chain verifiers against signed SDK fixtures.
export async function enrollCashFixture(owner, f) {
  const { intent, policy, snapshot } = f, actor = 'a'.repeat(64), now = Date.now(), challengeId = crypto.randomUUID();
  await createInventoryRegistrar({ pool: owner })({ sourceMint: intent.sourceMint,keyHandle: crypto.randomUUID(),envelopeHash: 'a'.repeat(64) });
  await createMintReservations({ pool: owner }).reserve({ requestId: intent.requestId,actorRef: crypto.randomUUID().replaceAll('-','').repeat(2),walletAddress: intent.walletAddress,policy });
  // Use the stored actor for the immutable approval/reservation binding.
  const { rows: [reservation] } = await owner.query('SELECT actor_ref FROM sol_rewards.mint_reservations WHERE request_id=$1',[intent.requestId]);
  const challenge = { challengeId,actorRef: reservation.actor_ref,issuedAt: now-1000,expiresAt: now+299000 };
  const intentHash = (await validateLaunchIntent(intent,policy)).intentHash, deploymentHash = await assertProgramSnapshot(snapshot.pins,snapshot.accounts);
  await owner.query(`INSERT INTO sol_rewards.launch_approvals(request_id,cluster,source_mint,policy_hash,intent_hash,actor_ref,challenge_id,challenge,authorization_signature,authorization_hash,intent,stage,message_base64,message_hash,deployment_hash,program_pins,lookup_tables,last_valid_block_height,simulation_slot,simulation_hash)
    VALUES($1,'mainnet-beta',$2,$3,$4,$5,$6,$7,$8,$9,$10,'create_lock','YQ==',$9,$11,$12,'[]',900,90,$9)`,
  [intent.requestId,intent.sourceMint,intent.policyHash,intentHash,reservation.actor_ref,challengeId,challenge,Buffer.alloc(64).toString('base64'),actor,intent,deploymentHash,JSON.stringify(snapshot.pins)]);
  const launchSignature = bs58.encode(Buffer.concat([key(intent.sourceMint).toBuffer(),key(intent.sourceMint).toBuffer()]));
  await owner.query(`INSERT INTO sol_rewards.launch_lock_proofs(proof_id,cluster,source_mint,request_id,policy_hash,intent_hash,message_hash,deployment_hash,signature,finalized_slot,observed_slot,sharing_config,state_hash,evidence_hash,graduated,sdk_version)
    VALUES($1,'mainnet-beta',$2,$3,$4,$5,$6,$7,$8,100,100,$9,$6,$6,false,'4.1.0')`,
  [crypto.randomUUID(),intent.sourceMint,intent.requestId,intent.policyHash,intentHash,actor,deploymentHash,launchSignature,pump.feeSharingConfigPda(key(intent.sourceMint)).toBase58()]);
  await owner.query('UPDATE sol_rewards.coin_state SET lock_verified=true WHERE source_mint=$1',[intent.sourceMint]);
  return launchSignature;
}
