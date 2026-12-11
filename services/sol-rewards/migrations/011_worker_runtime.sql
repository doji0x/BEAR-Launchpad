-- Scheduler metadata never grants signing, reservation release or receipt credit.
CREATE TABLE sol_rewards.runtime_leases (
  worker_address text PRIMARY KEY REFERENCES sol_rewards.cash_workers(worker_address),
  lease_owner uuid,
  lease_epoch bigint NOT NULL DEFAULT 0 CHECK(lease_epoch>=0),
  lease_until timestamptz NOT NULL DEFAULT '-infinity',
  source_cursor text NOT NULL DEFAULT ''
);
CREATE TABLE sol_rewards.runtime_cycles (
  cycle_id uuid PRIMARY KEY,
  worker_address text NOT NULL REFERENCES sol_rewards.cash_workers(worker_address),
  source_mint text NOT NULL,
  policy_hash text NOT NULL REFERENCES sol_rewards.policies(policy_hash),
  purpose text NOT NULL CHECK(purpose IN ('collection','official','child')),
  principal_lamports sol_rewards.atomic_amount NOT NULL,
  fee_ceiling_lamports sol_rewards.atomic_amount NOT NULL CHECK(fee_ceiling_lamports>0),
  rent_ceiling_lamports sol_rewards.atomic_amount NOT NULL,
  request_hash text NOT NULL CHECK(request_hash ~ '^[a-f0-9]{64}$'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK((purpose='collection' AND principal_lamports=0) OR (purpose<>'collection' AND principal_lamports>0))
);
CREATE TABLE sol_rewards.runtime_cycle_state (
  cycle_id uuid PRIMARY KEY REFERENCES sol_rewards.runtime_cycles(cycle_id),
  worker_address text NOT NULL,
  source_mint text NOT NULL,
  purpose text NOT NULL,
  status text NOT NULL DEFAULT 'active' CHECK(status IN ('active','finished')),
  finished_at timestamptz,
  verification_reason text,
  retry_class text,
  CHECK((status='finished')=(finished_at IS NOT NULL)),
  CHECK((verification_reason IS NULL)=(retry_class IS NULL))
);
CREATE UNIQUE INDEX runtime_one_active_cycle ON sol_rewards.runtime_cycle_state(worker_address,source_mint,purpose) WHERE status='active';
CREATE INDEX runtime_cycle_history ON sol_rewards.runtime_cycles(worker_address,source_mint,purpose,created_at DESC);
CREATE TABLE sol_rewards.runtime_binding_checks (
  receipt_id uuid NOT NULL REFERENCES sol_rewards.receipts(receipt_id),
  kind text NOT NULL CHECK(kind IN ('atomic','historical')),
  checked_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(receipt_id,kind)
);
CREATE FUNCTION sol_rewards.check_runtime_cycle() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS(SELECT 1 FROM sol_rewards.reward_sources s WHERE s.source_mint=NEW.source_mint AND s.policy_hash=NEW.policy_hash
    AND s.manifest->>'workerAddress'=NEW.worker_address) THEN RAISE EXCEPTION 'RUNTIME_SOURCE_REQUIRED'; END IF;
  RETURN NEW;
END; $$;
CREATE TRIGGER runtime_cycle_source BEFORE INSERT ON sol_rewards.runtime_cycles FOR EACH ROW EXECUTE FUNCTION sol_rewards.check_runtime_cycle();
CREATE TRIGGER immutable_runtime_cycles BEFORE UPDATE OR DELETE OR TRUNCATE ON sol_rewards.runtime_cycles FOR EACH STATEMENT EXECUTE FUNCTION sol_rewards.reject_history_change();
CREATE FUNCTION sol_rewards.check_runtime_state() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS(SELECT 1 FROM sol_rewards.runtime_cycles c WHERE c.cycle_id=NEW.cycle_id AND c.worker_address=NEW.worker_address
    AND c.source_mint=NEW.source_mint AND c.purpose=NEW.purpose) THEN RAISE EXCEPTION 'RUNTIME_CYCLE_CONFLICT'; END IF;
  IF TG_OP='UPDATE' AND (OLD.status='finished' OR (OLD.cycle_id,OLD.worker_address,OLD.source_mint,OLD.purpose) IS DISTINCT FROM
    (NEW.cycle_id,NEW.worker_address,NEW.source_mint,NEW.purpose)) THEN RAISE EXCEPTION 'RUNTIME_CYCLE_IMMUTABLE'; END IF;
  IF NEW.status='finished' AND NOT EXISTS(SELECT 1 FROM sol_rewards.cash_reservation_state r
    JOIN sol_rewards.cash_reservations c USING(reservation_id) JOIN sol_rewards.runtime_cycles q ON q.cycle_id=r.reservation_id
    WHERE r.reservation_id=NEW.cycle_id AND c.worker_address=NEW.worker_address AND c.source_mint=NEW.source_mint AND c.purpose=NEW.purpose
      AND c.principal_lamports=q.principal_lamports AND c.fee_ceiling_lamports=q.fee_ceiling_lamports AND c.rent_ceiling_lamports=q.rent_ceiling_lamports AND
    ((r.status='settled' AND EXISTS(SELECT 1 FROM sol_rewards.worker_settlements t WHERE t.attempt_id=NEW.cycle_id)) OR
     (r.status='cancelled' AND NOT EXISTS(SELECT 1 FROM sol_rewards.worker_signing_intents i WHERE i.attempt_id=NEW.cycle_id)))) THEN
    RAISE EXCEPTION 'RUNTIME_CYCLE_UNRESOLVED';
  END IF;
  RETURN NEW;
END; $$;
CREATE TRIGGER runtime_state_binding BEFORE INSERT OR UPDATE ON sol_rewards.runtime_cycle_state FOR EACH ROW EXECUTE FUNCTION sol_rewards.check_runtime_state();
CREATE TRIGGER runtime_state_retained BEFORE DELETE OR TRUNCATE ON sol_rewards.runtime_cycle_state FOR EACH STATEMENT EXECUTE FUNCTION sol_rewards.reject_history_change();
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA sol_rewards FROM PUBLIC;
