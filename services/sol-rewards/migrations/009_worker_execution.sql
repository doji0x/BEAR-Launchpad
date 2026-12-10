CREATE TABLE sol_rewards.worker_approvals (
  attempt_id uuid PRIMARY KEY,reservation_id uuid NOT NULL UNIQUE REFERENCES sol_rewards.cash_reservations(reservation_id),
  worker_address text NOT NULL,source_mint text NOT NULL,policy_hash text NOT NULL REFERENCES sol_rewards.policies(policy_hash),
  message_base64 text NOT NULL,message_hash text NOT NULL CHECK(message_hash ~ '^[a-f0-9]{64}$'),
  terms jsonb NOT NULL,terms_hash text NOT NULL CHECK(terms_hash ~ '^[a-f0-9]{64}$'),lookup_tables jsonb NOT NULL,
  last_valid_block_height sol_rewards.atomic_amount NOT NULL,prepared_slot sol_rewards.atomic_amount NOT NULL,
  simulation_hash text NOT NULL,created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE sol_rewards.worker_signing_intents (
  attempt_id uuid PRIMARY KEY REFERENCES sol_rewards.worker_approvals(attempt_id),message_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE sol_rewards.worker_signed_transactions (
  attempt_id uuid PRIMARY KEY REFERENCES sol_rewards.worker_signing_intents(attempt_id),signature text NOT NULL UNIQUE,
  message_hash text NOT NULL,transaction_base64 text NOT NULL,transaction_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE sol_rewards.worker_attempt_state (
  attempt_id uuid PRIMARY KEY REFERENCES sol_rewards.worker_approvals(attempt_id),
  outcome text NOT NULL DEFAULT 'prepared' CHECK(outcome IN ('prepared','signing','signed','pending','succeeded','failed','expired','abandoned','blocked')),
  lease_owner uuid,lease_epoch bigint NOT NULL DEFAULT 0,lease_until timestamptz,
  attempt_count integer NOT NULL DEFAULT 0,available_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE FUNCTION sol_rewards.bound_worker_approval() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
  IF NOT EXISTS(SELECT 1 FROM sol_rewards.cash_reservations r JOIN sol_rewards.cash_reservation_state s USING(reservation_id)
    WHERE r.reservation_id=NEW.reservation_id AND s.status='frozen' AND r.worker_address=NEW.worker_address
      AND r.source_mint=NEW.source_mint AND r.policy_hash=NEW.policy_hash)
    THEN RAISE EXCEPTION 'WORKER_RESERVATION_MISMATCH' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END; $$;
CREATE TRIGGER bounded_worker_approval BEFORE INSERT ON sol_rewards.worker_approvals FOR EACH ROW EXECUTE FUNCTION sol_rewards.bound_worker_approval();
CREATE FUNCTION sol_rewards.bound_worker_signature() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
  IF NOT EXISTS(SELECT 1 FROM sol_rewards.worker_approvals a JOIN sol_rewards.cash_reservation_state s USING(reservation_id)
    WHERE a.attempt_id=NEW.attempt_id AND a.message_hash=NEW.message_hash AND s.status='frozen')
    THEN RAISE EXCEPTION 'WORKER_SIGNATURE_MISMATCH' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END; $$;
CREATE TRIGGER bounded_worker_intent BEFORE INSERT ON sol_rewards.worker_signing_intents FOR EACH ROW EXECUTE FUNCTION sol_rewards.bound_worker_signature();
CREATE TRIGGER bounded_worker_signature BEFORE INSERT ON sol_rewards.worker_signed_transactions FOR EACH ROW EXECUTE FUNCTION sol_rewards.bound_worker_signature();
ALTER TABLE sol_rewards.cash_transactions ADD COLUMN debit_lamports sol_rewards.atomic_amount NOT NULL DEFAULT 0;
ALTER TABLE sol_rewards.cash_transactions DROP CONSTRAINT cash_transactions_check;
ALTER TABLE sol_rewards.cash_transactions ADD CONSTRAINT cash_net_change CHECK(post_lamports-pre_lamports=credit_lamports-debit_lamports);
CREATE TABLE sol_rewards.worker_settlements (
  attempt_id uuid PRIMARY KEY REFERENCES sol_rewards.worker_approvals(attempt_id),
  reservation_id uuid NOT NULL UNIQUE REFERENCES sol_rewards.cash_reservations(reservation_id),
  worker_address text NOT NULL,source_mint text NOT NULL,purpose text NOT NULL CHECK(purpose IN ('collection','official','child')),
  signature text,outcome text NOT NULL CHECK(outcome IN ('succeeded','failed','expired','abandoned')),
  principal_lamports sol_rewards.atomic_amount NOT NULL,fee_lamports sol_rewards.atomic_amount NOT NULL,
  rent_lamports sol_rewards.atomic_amount NOT NULL,gross_credit_lamports sol_rewards.atomic_amount NOT NULL,
  burned_units sol_rewards.atomic_amount NOT NULL,target_mint text,
  evidence_hash text NOT NULL CHECK(evidence_hash ~ '^[a-f0-9]{64}$'),evidence jsonb NOT NULL,
  settled_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY(worker_address,signature) REFERENCES sol_rewards.cash_transactions(worker_address,signature),
  CHECK((outcome IN ('expired','abandoned') AND signature IS NULL AND principal_lamports+fee_lamports+rent_lamports+gross_credit_lamports+burned_units=0)
    OR (outcome NOT IN ('expired','abandoned') AND signature IS NOT NULL)),
  CHECK(outcome<>'failed' OR principal_lamports+rent_lamports+gross_credit_lamports+burned_units=0)
);
CREATE INDEX worker_settlement_budget ON sol_rewards.worker_settlements(worker_address,source_mint,purpose,settled_at);
CREATE FUNCTION sol_rewards.bound_worker_settlement() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
  IF NOT EXISTS(SELECT 1 FROM sol_rewards.worker_approvals a JOIN sol_rewards.cash_reservations r USING(reservation_id)
    WHERE a.attempt_id=NEW.attempt_id AND r.reservation_id=NEW.reservation_id AND a.worker_address=NEW.worker_address
      AND r.source_mint=NEW.source_mint AND r.purpose=NEW.purpose AND r.target_mint IS NOT DISTINCT FROM NEW.target_mint
      AND NEW.principal_lamports<=r.principal_lamports AND NEW.fee_lamports<=r.fee_ceiling_lamports AND NEW.rent_lamports<=r.rent_ceiling_lamports)
    THEN RAISE EXCEPTION 'SETTLEMENT_RESERVATION_MISMATCH' USING ERRCODE='23514'; END IF;
  IF NEW.signature IS NOT NULL AND NOT EXISTS(SELECT 1 FROM sol_rewards.cash_transactions c JOIN sol_rewards.worker_signed_transactions t ON t.signature=c.signature
    WHERE t.attempt_id=NEW.attempt_id AND c.worker_address=NEW.worker_address AND c.signature=NEW.signature
      AND c.message_hash=t.message_hash AND c.credit_lamports=NEW.gross_credit_lamports
      AND c.debit_lamports=NEW.principal_lamports+NEW.fee_lamports+NEW.rent_lamports AND c.evidence->>'settlementHash'=NEW.evidence_hash)
    THEN RAISE EXCEPTION 'SETTLEMENT_CASH_PROOF_REQUIRED' USING ERRCODE='23514'; END IF;
  IF NEW.outcome='expired' AND NOT EXISTS(SELECT 1 FROM sol_rewards.worker_signed_transactions t
    WHERE t.attempt_id=NEW.attempt_id AND t.signature=NEW.evidence->>'signature' AND t.message_hash=NEW.evidence->>'messageHash')
    THEN RAISE EXCEPTION 'EXPIRY_SIGNED_IDENTITY_REQUIRED' USING ERRCODE='23514'; END IF;
  IF NEW.outcome='abandoned' AND (EXISTS(SELECT 1 FROM sol_rewards.worker_signing_intents WHERE attempt_id=NEW.attempt_id)
    OR NOT EXISTS(SELECT 1 FROM sol_rewards.worker_attempt_state WHERE attempt_id=NEW.attempt_id AND outcome='prepared'))
    THEN RAISE EXCEPTION 'SIGNING_INTENT_IRREVERSIBLE' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END; $$;
CREATE FUNCTION sol_rewards.enforce_worker_attempt_transition() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
  IF NEW.attempt_id<>OLD.attempt_id OR NEW.lease_epoch<OLD.lease_epoch OR NEW.attempt_count<OLD.attempt_count OR
    (OLD.outcome IN ('succeeded','failed','expired','abandoned') AND NEW IS DISTINCT FROM OLD) OR
    (NEW.outcome IN ('succeeded','failed','expired','abandoned') AND NOT EXISTS(SELECT 1 FROM sol_rewards.worker_settlements s WHERE s.attempt_id=NEW.attempt_id AND s.outcome=NEW.outcome)) OR
    (NEW.outcome<>OLD.outcome AND NEW.outcome NOT IN ('succeeded','failed','expired','abandoned') AND NOT (
      OLD.outcome='prepared' AND NEW.outcome='signing' OR OLD.outcome='signing' AND NEW.outcome='signed' OR
      OLD.outcome IN ('signed','pending') AND NEW.outcome IN ('pending','blocked')))
    THEN RAISE EXCEPTION 'WORKER_STATE_TRANSITION' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END; $$;
CREATE TRIGGER worker_attempt_transition BEFORE UPDATE ON sol_rewards.worker_attempt_state FOR EACH ROW EXECUTE FUNCTION sol_rewards.enforce_worker_attempt_transition();
CREATE TRIGGER bounded_worker_settlement BEFORE INSERT ON sol_rewards.worker_settlements FOR EACH ROW EXECUTE FUNCTION sol_rewards.bound_worker_settlement();
ALTER TABLE sol_rewards.cash_reservation_state DROP CONSTRAINT cash_reservation_state_status_check;
ALTER TABLE sol_rewards.cash_reservation_state ADD CHECK(status IN ('reserved','frozen','cancelled','settled'));
CREATE OR REPLACE FUNCTION sol_rewards.enforce_cash_reservation_transition() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
  IF NEW.reservation_id<>OLD.reservation_id OR (NEW.status<>OLD.status AND NOT (
    OLD.status='reserved' AND NEW.status IN ('frozen','cancelled') OR
    OLD.status='frozen' AND NEW.status='settled' AND EXISTS(SELECT 1 FROM sol_rewards.worker_settlements WHERE reservation_id=NEW.reservation_id))) THEN
    RAISE EXCEPTION 'CASH_STATE_TRANSITION' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END; $$;
DO $$ DECLARE relation text; BEGIN
  FOREACH relation IN ARRAY ARRAY['worker_approvals','worker_signing_intents','worker_signed_transactions','worker_settlements'] LOOP
    EXECUTE format('CREATE TRIGGER immutable_history BEFORE UPDATE OR DELETE OR TRUNCATE ON sol_rewards.%I FOR EACH STATEMENT EXECUTE FUNCTION sol_rewards.reject_history_change()',relation);
  END LOOP;
END; $$;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA sol_rewards FROM PUBLIC;
CREATE VIEW sol_rewards.public_worker_settlements AS SELECT source_mint,purpose,target_mint,signature,outcome,
  principal_lamports::text,fee_lamports::text,rent_lamports::text,burned_units::text,settled_at FROM sol_rewards.worker_settlements;
