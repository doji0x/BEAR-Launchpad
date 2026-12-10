import { createPublicKey, sign, verify } from 'node:crypto';
import bs58 from 'bs58';
import { address, exactKeys, hashValue, requireValue, RewardError, sha256, uuid } from '../../../base44/shared/solRewards/primitives.js';
import { cashAudit, lockCash } from './cash-common.js';
import { transaction } from './database.js';
import { createWorkerSigner } from './worker-signer.js';
import { loadWorkerEnvironmentKey } from './worker-env-key.js';

const publicPrefix = Buffer.from('302a300506032b6570032100', 'hex');

function identityFor(identity, workerAddress) {
  exactKeys(identity, ['workerAddress', 'attemptId', 'messageHash']);
  address(identity.workerAddress); uuid(identity.attemptId); hashValue(identity.messageHash);
  requireValue(identity.workerAddress === workerAddress, 'WORKER_WALLET_MISMATCH');
  return { ...identity };
}

const custodyQuery = `SELECT c.*,a.message_base64 FROM sol_rewards.worker_custody_signatures c
  JOIN sol_rewards.worker_approvals a USING(attempt_id)
  WHERE c.attempt_id=$1 AND c.worker_address=$2 AND c.message_hash=$3
    AND a.worker_address=c.worker_address AND a.message_hash=c.message_hash`;

async function checkedSignature(row, publicKey) {
  try {
    const signature = bs58.decode(row.signature), message = Buffer.from(row.message_base64, 'base64');
    requireValue(signature.length === 64 && message.toString('base64') === row.message_base64 &&
      await sha256(row.message_base64) === row.message_hash && verify(null, message, publicKey, signature), 'WORKER_CUSTODY_CORRUPTED');
    return Uint8Array.from(signature);
  } catch { throw new RewardError('WORKER_CUSTODY_CORRUPTED'); }
}

export function createEnvironmentWorkerCustody({ pool, workerAddress, env = process.env, allowSigning = false }) {
  address(workerAddress);
  requireValue(typeof pool?.connect === 'function' && typeof pool?.query === 'function' && typeof allowSigning === 'boolean', 'WORKER_CUSTODY_REQUIRED');
  const publicKey = createPublicKey({ key: Buffer.concat([publicPrefix, bs58.decode(workerAddress)]), format: 'der', type: 'spki' });
  // Recovery works with no secret loaded, including after signing is paused.
  const wallet = allowSigning ? loadWorkerEnvironmentKey(env) : null;
  requireValue(!wallet || wallet.workerAddress === workerAddress, 'WORKER_WALLET_MISMATCH');
  return Object.freeze({
    workerAddress,
    async signMessage(identity, suppliedBytes) {
      identity = identityFor(identity, workerAddress);
      requireValue(allowSigning, 'WORKER_SIGNING_DISABLED');
      requireValue(suppliedBytes instanceof Uint8Array && suppliedBytes.length > 0 && suppliedBytes.length <= 1232, 'UNAPPROVED_WORKER_MESSAGE');
      // Copy before awaiting: a caller cannot mutate bytes after validation.
      const message = Buffer.from(suppliedBytes), base64 = message.toString('base64');
      requireValue(await sha256(base64) === identity.messageHash, 'UNAPPROVED_WORKER_MESSAGE');
      return transaction(pool, async client => {
        // A durable custody result must not depend on an asynchronous WAL flush.
        await client.query('SET LOCAL synchronous_commit = on');
        await lockCash(client, workerAddress);
        const { rows: [row] } = await client.query(`SELECT a.*,s.status AS reservation_status,t.outcome,i.message_hash AS intent_hash
          FROM sol_rewards.worker_approvals a JOIN sol_rewards.worker_signing_intents i USING(attempt_id)
          JOIN sol_rewards.worker_attempt_state t USING(attempt_id)
          JOIN sol_rewards.cash_reservation_state s USING(reservation_id) WHERE a.attempt_id=$1`, [identity.attemptId]);
        requireValue(row && row.worker_address === workerAddress && row.message_hash === identity.messageHash &&
          row.intent_hash === identity.messageHash && row.message_base64 === base64, 'WORKER_CUSTODY_APPROVAL_REQUIRED');
        const { rows: [prior] } = await client.query(custodyQuery, [identity.attemptId, workerAddress, identity.messageHash]);
        if (prior) return checkedSignature(prior, publicKey);
        requireValue(row.reservation_status === 'frozen' && row.outcome === 'signing', 'WORKER_SIGNING_UNAVAILABLE');
        const signature = sign(null, message, wallet.key);
        requireValue(verify(null, message, publicKey, signature), 'INVALID_TRANSACTION_SIGNATURE');
        const encoded = bs58.encode(signature);
        await client.query(`INSERT INTO sol_rewards.worker_custody_signatures(attempt_id,worker_address,message_hash,signature)
          VALUES($1,$2,$3,$4)`, [identity.attemptId, workerAddress, identity.messageHash, encoded]);
        await cashAudit(client, row, 'worker.custody_saved', {
          attemptId: identity.attemptId, messageHash: identity.messageHash, evidenceHash: await sha256(encoded),
        }, crypto.randomUUID());
        // The transaction helper commits the signature, audit and outbox before
        // returning it. No signature escapes an aborted/uncertain commit.
        return Uint8Array.from(signature);
      });
    },
    async recoverSignature(identity) {
      identity = identityFor(identity, workerAddress);
      const { rows: [row] } = await pool.query(custodyQuery, [identity.attemptId, workerAddress, identity.messageHash]);
      return row ? checkedSignature(row, publicKey) : null;
    },
  });
}

// Explicit composition, never a fallback when another custody provider fails.
// The public entry point still accepts an attempt ID, not arbitrary bytes.
export function createEnvironmentWorkerSigner({ pool, connection, workerAddress, env = process.env, allowSigning = false }) {
  const managedSigner = createEnvironmentWorkerCustody({ pool, workerAddress, env, allowSigning });
  return createWorkerSigner({ pool, connection, managedSigner, allowSigning });
}
