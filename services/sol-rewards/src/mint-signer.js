import { createRequire } from 'node:module';
import bs58 from 'bs58';
import { canonicalJson, hashValue, requireValue, RewardError, sha256, uuid } from '../../../base44/shared/solRewards/primitives.js';
import { validatePolicy } from '../../../base44/shared/solRewards/policy.js';
import { MAINNET_GENESIS, MAX_TRANSACTION_BYTES, readVerifiedLookupTables, validateLaunchTransaction, verifyTransactionSignatures, verifyWalletAuthorization } from './launch.js';
import { restoreLookupTables, serializeLookupTables } from './launch-registry.js';
import { assertProgramSnapshot, assertSnapshot, programPinKeys } from './program-pins.js';
import { pump } from './pump-adapter.js';
import { transaction } from './database.js';
import { appendAudit } from './journal.js';
const require = createRequire(import.meta.url);
const { VersionedTransaction, PublicKey } = require('@solana/web3.js');
const { NATIVE_MINT } = require('@solana/spl-token');
const key = value => new PublicKey(value);

export function decodeLaunchTransaction(base64) {
  requireValue(typeof base64 === 'string' && base64.length > 0 && base64.length <= 1644, 'INVALID_LAUNCH_TRANSACTION');
  const bytes = Buffer.from(base64,'base64');
  requireValue(bytes.length <= MAX_TRANSACTION_BYTES && bytes.toString('base64') === base64, 'INVALID_LAUNCH_TRANSACTION');
  let result;
  try { result = VersionedTransaction.deserialize(bytes); } catch { requireValue(false,'INVALID_LAUNCH_TRANSACTION'); }
  requireValue(Buffer.from(result.serialize()).equals(bytes), 'NONCANONICAL_LAUNCH_TRANSACTION');
  return result;
}

export async function validateStoredApproval(row, launchTransaction) {
  const policy = await validatePolicy(row.manifest, { requireReady: true });
  requireValue(policy.policyHash === row.policy_hash && await sha256(row.message_base64) === row.message_hash &&
    Buffer.from(launchTransaction.message.serialize()).toString('base64') === row.message_base64, 'APPROVAL_MESSAGE_CORRUPTED');
  const authorization = await verifyWalletAuthorization(row.intent,row.manifest,row.challenge,Buffer.from(row.authorization_signature,'base64'),row.actor_ref,new Date(row.created_at).getTime());
  requireValue(authorization.intentHash === row.intent_hash && authorization.authorizationHash === row.authorization_hash, 'APPROVAL_AUTHORIZATION_CORRUPTED');
  requireValue(row.intent.requestId === row.request_id && row.intent.sourceMint === row.source_mint && row.intent.policyHash === row.policy_hash, 'APPROVAL_IDENTITY_CORRUPTED');
  await validateLaunchTransaction({ transaction: launchTransaction, intent: row.intent, policy: row.manifest, stage: row.stage,
    lookupTables: restoreLookupTables(row.lookup_tables), expectedMessageHash: row.message_hash });
}

// A new read before signing/sending: preparation's earlier simulation is not a
// permit to use stale deployments, occupied mint accounts or an expired hash.
export async function checkLaunchFresh(connection, row, launchTransaction, { requireAllSignatures = false } = {}) {
  requireValue(await connection.getGenesisHash() === MAINNET_GENESIS, 'WRONG_CLUSTER');
  const height = await connection.getBlockHeight('finalized');
  requireValue(Number.isSafeInteger(height) && height >= 0 && BigInt(height) <= BigInt(row.last_valid_block_height), 'LAUNCH_APPROVAL_EXPIRED');
  const minimumSlot = Number(row.simulation_slot);
  requireValue(Number.isSafeInteger(minimumSlot) && minimumSlot > 0, 'INVALID_SIMULATION_SLOT');
  const mint = key(row.source_mint);
  const accounts = [mint,pump.feeSharingConfigPda(mint),pump.bondingCurvePda(mint),pump.canonicalPumpPoolPdaWithQuote(mint,NATIVE_MINT),...programPinKeys(row.program_pins)];
  const snapshot = await connection.getMultipleAccountsInfoAndContext(accounts, { commitment: 'finalized',minContextSlot: minimumSlot });
  assertSnapshot(snapshot,minimumSlot,10,'STALE_SIGNING_SNAPSHOT');
  requireValue(snapshot.value.slice(0,4).every(info => info === null), 'MINT_ALREADY_OCCUPIED');
  requireValue(await assertProgramSnapshot(row.program_pins,snapshot.value.slice(4)) === row.deployment_hash, 'PROGRAM_DEPLOYMENT_CHANGED');
  const tables = await readVerifiedLookupTables(connection,row.lookup_tables.map(table => table.address),snapshot.context.slot);
  requireValue(canonicalJson(serializeLookupTables(tables)) === canonicalJson(row.lookup_tables), 'LOOKUP_SNAPSHOT_CHANGED');
  const lifetime = await connection.isBlockhashValid(launchTransaction.message.recentBlockhash, { commitment: 'finalized',minContextSlot: snapshot.context.slot });
  requireValue(Number.isSafeInteger(lifetime?.context?.slot) && lifetime.context.slot >= snapshot.context.slot && lifetime.value === true, 'BLOCKHASH_UNUSABLE');
  const result = await connection.simulateTransaction(launchTransaction, { commitment: 'finalized',minContextSlot: snapshot.context.slot,
    sigVerify: requireAllSignatures,replaceRecentBlockhash: false });
  requireValue(Number.isSafeInteger(result.context?.slot) && result.context.slot >= snapshot.context.slot && result.value?.err === null && Number.isSafeInteger(result.value.unitsConsumed) && result.value.unitsConsumed > 0 && result.value.unitsConsumed <= row.intent.computeUnits, 'LAUNCH_SIMULATION_FAILED');
  return { slot: result.context.slot };
}

const result = row => ({ requestId: row.request_id,sourceMint: row.source_mint,messageHash: row.message_hash,
  signature: row.signature,transactionHash: row.transaction_hash,activationEnabled: false });

export function createRestrictedMintSigner({ pool, connection, vaultReader }) {
  requireValue(typeof vaultReader?.signMessage === 'function', 'MINT_VAULT_REQUIRED');
  const api = {
    // Phantom signs first. We preserve that signature, add only the mint
    // signature, and commit the complete executable bytes before returning.
    // No externally supplied message, blockhash, recipient or key handle is used.
    async signApproved({ requestId, actorRef, walletTransactionBase64, correlationId = crypto.randomUUID() }) {
      uuid(requestId); hashValue(actorRef); uuid(correlationId);
      const { rows: [row] } = await pool.query(`SELECT a.*,p.manifest,i.key_handle,i.envelope_hash,r.wallet_address,
        r.actor_ref AS reservation_actor,r.policy_hash AS reservation_policy,r.source_mint AS reservation_mint,r.expires_at,s.phase
        FROM sol_rewards.launch_approvals a JOIN sol_rewards.policies p USING(policy_hash)
        JOIN sol_rewards.mint_reservations r USING(request_id) JOIN sol_rewards.mint_inventory i ON i.source_mint=r.source_mint
        JOIN sol_rewards.mint_lifecycle s ON s.source_mint=r.source_mint WHERE a.request_id=$1`, [requestId]);
      try {
        requireValue(row?.actor_ref === actorRef && row.reservation_actor === actorRef && row.reservation_policy === row.policy_hash && row.reservation_mint === row.source_mint && row.wallet_address === row.intent.walletAddress, 'MINT_SIGNING_RESERVATION_MISMATCH');
        const launchTransaction = decodeLaunchTransaction(walletTransactionBase64);
        await validateStoredApproval(row,launchTransaction);
        requireValue(launchTransaction.signatures[0].some(byte => byte !== 0) && launchTransaction.signatures[1].every(byte => byte === 0), 'WALLET_ONLY_SIGNATURE_REQUIRED');
        await verifyTransactionSignatures(launchTransaction,{ requireAll: false });
        const walletHash = await sha256(walletTransactionBase64);
        const { rows: [prior] } = await pool.query(`SELECT t.*,i.wallet_transaction_hash FROM sol_rewards.launch_signed_transactions t
          JOIN sol_rewards.mint_signing_intents i USING(request_id) WHERE request_id=$1`, [requestId]);
        if (prior) {
          requireValue(prior.wallet_transaction_hash === walletHash, 'MINT_SIGNING_CONFLICT');
          return result(prior);
        }
        requireValue(['prepared','signing'].includes(row.phase) && Date.now() < new Date(row.expires_at).getTime(), 'MINT_SIGNING_NOT_AVAILABLE');
        await checkLaunchFresh(connection,row,launchTransaction);
        const concurrent = await transaction(pool, async client => {
          const { rows: [state] } = await client.query(`SELECT s.phase,r.expires_at>clock_timestamp() AS valid_reservation
            FROM sol_rewards.mint_lifecycle s JOIN sol_rewards.mint_reservations r USING(source_mint) WHERE s.source_mint=$1 FOR UPDATE OF s`, [row.source_mint]);
          requireValue(['prepared','signing','signed'].includes(state.phase) && state.valid_reservation, 'MINT_SIGNING_NOT_AVAILABLE');
          if (state.phase === 'signed') {
            const { rows: [saved] } = await client.query(`SELECT t.*,i.wallet_transaction_hash FROM sol_rewards.launch_signed_transactions t JOIN sol_rewards.mint_signing_intents i USING(request_id) WHERE request_id=$1`,[requestId]);
            requireValue(saved?.wallet_transaction_hash === walletHash,'MINT_SIGNING_CONFLICT');
            return saved;
          }
          const inserted = await client.query(`INSERT INTO sol_rewards.mint_signing_intents(request_id,source_mint,message_hash,wallet_transaction_base64,wallet_transaction_hash)
            VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING RETURNING request_id`, [requestId,row.source_mint,row.message_hash,walletTransactionBase64,walletHash]);
          const { rows: [intent] } = await client.query('SELECT * FROM sol_rewards.mint_signing_intents WHERE request_id=$1', [requestId]);
          requireValue(intent?.wallet_transaction_hash === walletHash && intent.message_hash === row.message_hash && intent.source_mint === row.source_mint, 'MINT_SIGNING_CONFLICT');
          if (inserted.rowCount) {
            await client.query("UPDATE sol_rewards.mint_lifecycle SET phase='signing' WHERE source_mint=$1", [row.source_mint]);
          }
          await appendAudit(client,`mainnet-beta:${row.source_mint}`,inserted.rowCount ? 'mint.signing_authorized' : 'mint.signing_replayed', { sourceMint: row.source_mint,policyHash: row.policy_hash,requestId,messageHash: row.message_hash,transactionHash: walletHash }, { correlationId });
          return null;
        });
        if (concurrent) return result(concurrent);
        // An uncertain intent COMMIT throws before this point. Recovery retries
        // exactly the same approved Ed25519 message, never a replacement blockhash.
        const mintSignature = await vaultReader.signMessage({ sourceMint: row.source_mint,keyHandle: row.key_handle,envelopeHash: row.envelope_hash },launchTransaction.message.serialize());
        launchTransaction.signatures[1] = Uint8Array.from(mintSignature);
        await verifyTransactionSignatures(launchTransaction);
        const fullBase64 = Buffer.from(launchTransaction.serialize()).toString('base64'), transactionHash = await sha256(fullBase64), signature = bs58.encode(launchTransaction.signatures[0]);
        return await transaction(pool, async client => {
          const { rows: [state] } = await client.query('SELECT phase FROM sol_rewards.mint_lifecycle WHERE source_mint=$1 FOR UPDATE', [row.source_mint]);
          requireValue(['signing','signed'].includes(state.phase), 'MINT_SIGNING_NOT_AVAILABLE');
          const inserted = await client.query(`INSERT INTO sol_rewards.launch_signed_transactions(request_id,source_mint,message_hash,signature,transaction_base64,transaction_hash)
            VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING RETURNING *`, [requestId,row.source_mint,row.message_hash,signature,fullBase64,transactionHash]);
          const saved = inserted.rows[0] ?? (await client.query('SELECT * FROM sol_rewards.launch_signed_transactions WHERE request_id=$1', [requestId])).rows[0];
          requireValue(saved?.transaction_hash === transactionHash && saved.transaction_base64 === fullBase64, 'SIGNED_LAUNCH_CONFLICT');
          if (inserted.rowCount) {
            await client.query('INSERT INTO sol_rewards.launch_submission_state(request_id) VALUES($1)', [requestId]);
            await client.query("UPDATE sol_rewards.mint_lifecycle SET phase='signed' WHERE source_mint=$1", [row.source_mint]);
            await appendAudit(client,`mainnet-beta:${row.source_mint}`,'mint.signed', { sourceMint: row.source_mint,policyHash: row.policy_hash,requestId,messageHash: row.message_hash,transactionHash,signature }, { correlationId });
          }
          return result(saved);
        });
      } catch (error) {
        const denied = error instanceof RewardError && error.code !== 'MINT_SIGNING_UNAVAILABLE';
        if (row) await transaction(pool,client => appendAudit(client,`mainnet-beta:${row.source_mint}`,denied ? 'mint.signing_rejected' : 'mint.signing_unresolved', {
          sourceMint: row.source_mint,policyHash: row.policy_hash,requestId,reasonCode: denied ? 'SIGNING_NOT_VERIFIED' : 'SIGNING_UNAVAILABLE',
        },{ correlationId }));
        throw error;
      }
    },
    async resumeApproved({ requestId,actorRef,correlationId = crypto.randomUUID() }) {
      uuid(requestId); hashValue(actorRef); uuid(correlationId);
      const { rows: [row] } = await pool.query(`SELECT i.wallet_transaction_base64,r.actor_ref
        FROM sol_rewards.mint_signing_intents i JOIN sol_rewards.mint_reservations r USING(request_id) WHERE request_id=$1`,[requestId]);
      requireValue(row?.actor_ref === actorRef,'MINT_SIGNING_RESERVATION_MISMATCH');
      return api.signApproved({ requestId,actorRef,correlationId,walletTransactionBase64: row.wallet_transaction_base64 });
    },
  };
  return api;
}
