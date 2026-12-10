import { PublicKey } from '@solana/web3.js';
import { address, atomic, canonicalJson, exactKeys, MAX_U64, requireValue, RewardError, sha256, uuid } from '../../../base44/shared/solRewards/primitives.js';
import { verificationFailure } from '../../../base44/shared/solRewards/verificationFailure.js';
import { entitlements } from '../../../base44/shared/solRewards/policy.js';
import { transaction } from './database.js';
import { cashAudit, cashControlsHash, cashRow, cashSource, lockCash } from './cash-common.js';
import { readCashAccount } from './cash-proof.js';
import { readLockedAccounts } from './lock-proof.js';
import { boundedCashRpc } from './cash-rpc.js';

const amount = value => atomic(value,{ max: MAX_U64 });
const total = async (client,sql,args) => BigInt((await client.query(sql,args)).rows[0].total);
const reservationQuery = `SELECT r.*,s.status FROM sol_rewards.cash_reservations r JOIN sol_rewards.cash_reservation_state s USING(reservation_id) WHERE reservation_id=$1`;

export function createCashReservations({ pool,connection }) {
  connection=boundedCashRpc(connection);
  return {
    async reserve(input,{ correlationId = crypto.randomUUID() } = {}) {
      exactKeys(input,['reservationId','sourceMint','purpose','principalLamports','feeCeilingLamports','rentCeilingLamports']);
      uuid(input.reservationId); address(input.sourceMint); uuid(correlationId);
      requireValue(['official','child','collection'].includes(input.purpose),'INVALID_PURPOSE');
      const principal=amount(input.principalLamports),fee=amount(input.feeCeilingLamports),rent=amount(input.rentCeilingLamports),allIn=principal+fee+rent;
      requireValue(fee > 0n && (input.purpose === 'collection' ? principal === 0n : principal > 0n),'INVALID_RESERVATION_AMOUNT');
      const source=await cashSource(pool,input.sourceMint), policy=source.manifest, worker=await cashRow(pool,policy.workerAddress);
      requireValue(worker && worker.controls_hash === await cashControlsHash(policy),'CASH_WORKER_POLICY_CONFLICT');
      const target=input.purpose === 'official' ? policy.officialMint : input.purpose === 'child' ? input.sourceMint : null;
      const requestHash=await sha256(canonicalJson({ ...input,policyHash: source.policy_hash,workerAddress: worker.worker_address,targetMint: target }));
      try { return await transaction(pool,async client => {
        const cursor=await lockCash(client,worker.worker_address);
        const { rows: [old] }=await client.query(reservationQuery,[input.reservationId]);
        if (old) { requireValue(old.request_hash === requestHash,'CASH_RESERVATION_CONFLICT'); return { status: old.status,reservationId: old.reservation_id,duplicate: true,executable: false }; }
        requireValue(allIn <= BigInt(policy.maximumCycleSpendLamports),'CYCLE_SPEND_LIMIT');
        requireValue(cursor.phase === 'reading' && cursor.scan_id === null,'CASH_HISTORY_PENDING');
        const slot=Number(cursor.checkpoint_slot); requireValue(Number.isSafeInteger(slot),'INVALID_CASH_SLOT');
        const head=async minimum => {
          const page=await connection.getSignaturesForAddress(new PublicKey(worker.worker_address),{ limit: 1,minContextSlot: minimum },'finalized');
          requireValue(Array.isArray(page) && page.length === (cursor.checkpoint_signature ? 1 : 0),'CASH_HISTORY_STALE');
          if (page.length) requireValue(page[0].signature === cursor.checkpoint_signature && page[0].slot.toString() === cursor.checkpoint_slot && page[0].confirmationStatus === 'finalized','CASH_HISTORY_STALE');
        };
        await head(slot);
        const locked=await readLockedAccounts(connection,{ intent: source.intent,policy,minimumSlot: slot,programPins: source.program_pins,allowZeroSupply: true });
        const cash=await readCashAccount(connection,worker.worker_address,Number(locked.proof.observedSlot));
        await head(Number(cash.slot));
        requireValue(cash.balanceLamports === cursor.balance_lamports,'CASH_BALANCE_MISMATCH');
        // Bindings can arrive out of receipt order. Recompute cumulative integer
        // budgets from only bound certificates; summing old per-receipt deltas
        // could release rounding carry belonging to an unbound receipt.
        const { rows: qualified }=await client.query(`SELECT source_mint,sum(qualified_worker_lamports)::text AS total
          FROM sol_rewards.cash_verified_qualified WHERE worker_address=$1 GROUP BY source_mint`,[worker.worker_address]);
        let eligible=0n,ops=0n,backed=0n;
        for (const coin of qualified) {
          const budget=entitlements(coin.total);
          if (coin.source_mint === input.sourceMint && input.purpose !== 'collection') eligible=BigInt(budget[input.purpose]);
          ops+=BigInt(budget.operations);
          backed+=BigInt(budget.official)+BigInt(budget.child)+BigInt(budget.operations);
        }
        const seeds=await total(client,'SELECT coalesce(sum(amount_lamports),0)::text AS total FROM sol_rewards.cash_operating_seeds WHERE worker_address=$1',[worker.worker_address]);
        requireValue(seeds >= BigInt(policy.operatingSeedLamports),'OPERATING_SEED_REQUIRED');
        const { rows: [reserved] }=await client.query(`SELECT
          coalesce(sum(r.principal_lamports) FILTER(WHERE r.source_mint=$2 AND r.purpose=$3),0)::text AS principal,
          coalesce(sum(r.fee_ceiling_lamports+r.rent_ceiling_lamports),0)::text AS operations,
          coalesce(sum(r.principal_lamports+r.fee_ceiling_lamports+r.rent_ceiling_lamports),0)::text AS cash
          FROM sol_rewards.cash_reservations r JOIN sol_rewards.cash_reservation_state s USING(reservation_id)
          WHERE r.worker_address=$1 AND s.status IN ('reserved','frozen')`,[worker.worker_address,input.sourceMint,input.purpose]);
        const { rows: [spent] }=await client.query(`SELECT
          coalesce(sum(principal_lamports) FILTER(WHERE source_mint=$2 AND purpose=$3),0)::text AS source_principal,
          coalesce(sum(principal_lamports),0)::text AS principal,
          coalesce(sum(fee_lamports+rent_lamports),0)::text AS operations,
          coalesce(sum(principal_lamports+fee_lamports+rent_lamports) FILTER(WHERE settled_at>clock_timestamp()-interval '24 hours'),0)::text AS recent
          FROM sol_rewards.worker_settlements WHERE worker_address=$1`,[worker.worker_address,input.sourceMint,input.purpose]);
        requireValue(principal+BigInt(reserved.principal)+BigInt(spent.source_principal) <= eligible,'INSUFFICIENT_QUALIFIED_BUDGET');
        requireValue(fee+rent+BigInt(reserved.operations)+BigInt(spent.operations)+BigInt(policy.operatingFloorLamports) <= seeds+ops,'INSUFFICIENT_OPERATING_RESERVE');
        // Every unresolved reservation can still consume today's wallet budget,
        // including ones created before midnight. No lease or date releases it.
        requireValue(allIn+BigInt(reserved.cash)+BigInt(spent.recent) <= BigInt(policy.maximumDailySpendLamports),'DAILY_SPEND_LIMIT');
        const protectedLamports=BigInt(cash.balanceLamports)-backed-seeds+BigInt(spent.principal)+BigInt(spent.operations);
        requireValue(protectedLamports >= 0n && BigInt(cash.balanceLamports)-protectedLamports-BigInt(reserved.cash)-allIn >= BigInt(policy.operatingFloorLamports),'INSUFFICIENT_SHARED_CASH');
        const snapshot={ schemaVersion: 1,workerAddress: worker.worker_address,slot: cash.slot,balanceLamports: cash.balanceLamports,
          checkpointSignature: cursor.checkpoint_signature,cursorRevision: cursor.revision,lockStateHash: locked.proof.stateHash,deploymentHash: locked.proof.deploymentHash,
          eligibleLamports: eligible.toString(),operationsLamports: ops.toString(),seedLamports: seeds.toString(),protectedLamports: protectedLamports.toString(),reserved,spent,executable: false };
        const snapshotHash=await sha256(canonicalJson(snapshot));
        await client.query(`INSERT INTO sol_rewards.cash_reservations(reservation_id,worker_address,source_mint,policy_hash,purpose,principal_lamports,fee_ceiling_lamports,rent_ceiling_lamports,target_mint,request_hash,snapshot_hash,snapshot)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,[input.reservationId,worker.worker_address,input.sourceMint,source.policy_hash,input.purpose,input.principalLamports,input.feeCeilingLamports,input.rentCeilingLamports,target,requestHash,snapshotHash,snapshot]);
        await client.query('INSERT INTO sol_rewards.cash_reservation_state(reservation_id) VALUES($1)',[input.reservationId]);
        await cashAudit(client,{ ...worker,source_mint: input.sourceMint,policy_hash: source.policy_hash },'cash.reserved',
          { reservationId: input.reservationId,purpose: input.purpose,amountLamports: input.principalLamports,feeLamports: input.feeCeilingLamports,rentLamports: input.rentCeilingLamports,evidenceHash: snapshotHash },correlationId);
        return { status: 'reserved',reservationId: input.reservationId,duplicate: false,executable: false };
      }); } catch(error) {
        // Business rejection rolls back its attempted reservation first. Record
        // a bounded denial separately; storage failures must propagate directly.
        if (error instanceof RewardError) await transaction(pool,client => cashAudit(client,
          { ...worker,source_mint: input.sourceMint,policy_hash: source.policy_hash },'cash.reservation_rejected',
          { reservationId: input.reservationId,...verificationFailure(error) },correlationId));
        throw error;
      }
    },
    async freeze({ reservationId,correlationId = crypto.randomUUID() }) { return transition('frozen',reservationId,correlationId); },
    async cancelUnsigned({ reservationId,correlationId = crypto.randomUUID() }) { return transition('cancelled',reservationId,correlationId); },
  };
  async function transition(status,reservationId,correlationId) {
    uuid(reservationId); uuid(correlationId);
    const { rows: [record] }=await pool.query(reservationQuery,[reservationId]); requireValue(record,'CASH_RESERVATION_REQUIRED');
    return transaction(pool,async client => {
      await lockCash(client,record.worker_address);
      const { rows: [saved] }=await client.query(reservationQuery,[reservationId]);
      if (saved.status === status) return { status,duplicate: true,executable: false };
      requireValue(saved.status === 'reserved','CASH_RESERVATION_IRREVERSIBLE');
      await client.query('UPDATE sol_rewards.cash_reservation_state SET status=$2 WHERE reservation_id=$1',[reservationId,status]);
      await cashAudit(client,saved,status === 'frozen' ? 'cash.frozen' : 'cash.cancelled',{ reservationId },correlationId);
      return { status,duplicate: false,executable: false };
    });
  }
}
