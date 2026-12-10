-- Reservation-only release. No signed spending or balance/debit override API.
CREATE TABLE sol_rewards.cash_workers (
  worker_address text PRIMARY KEY,
  source_mint text NOT NULL,
  policy_hash text NOT NULL REFERENCES sol_rewards.policies(policy_hash),
  controls_hash text NOT NULL CHECK(controls_hash ~ '^[a-f0-9]{64}$'),
  opening_slot sol_rewards.atomic_amount NOT NULL,
  opening_hash text NOT NULL CHECK(opening_hash ~ '^[a-f0-9]{64}$'),
  opening_evidence jsonb NOT NULL
);
CREATE TABLE sol_rewards.cash_cursors (
  worker_address text PRIMARY KEY REFERENCES sol_rewards.cash_workers(worker_address),
  checkpoint_signature text, checkpoint_slot sol_rewards.atomic_amount NOT NULL,
  revision bigint NOT NULL DEFAULT 0 CHECK(revision>=0),
  balance_lamports sol_rewards.atomic_amount NOT NULL DEFAULT 0,
  phase text NOT NULL DEFAULT 'reading' CHECK(phase IN ('reading','applying')),
  scan_id uuid, head_signature text,head_slot sol_rewards.atomic_amount,
  before_signature text,before_slot sol_rewards.atomic_amount,next_ordinal bigint NOT NULL DEFAULT 0 CHECK(next_ordinal>=0),
  CHECK((scan_id IS NULL)=(head_signature IS NULL)),CHECK((head_signature IS NULL)=(head_slot IS NULL)),
  CHECK((before_signature IS NULL)=(before_slot IS NULL)),
  CHECK(scan_id IS NOT NULL OR (before_signature IS NULL AND next_ordinal=0 AND phase='reading'))
);
CREATE TABLE sol_rewards.cash_history_items (
  scan_id uuid NOT NULL,ordinal bigint NOT NULL CHECK(ordinal>=0),worker_address text NOT NULL REFERENCES sol_rewards.cash_workers(worker_address),
  signature text NOT NULL,finalized_slot sol_rewards.atomic_amount NOT NULL,listed_failed boolean NOT NULL,
  PRIMARY KEY(scan_id,ordinal),UNIQUE(worker_address,signature)
);
CREATE TABLE sol_rewards.cash_transactions (
  worker_address text NOT NULL REFERENCES sol_rewards.cash_workers(worker_address),signature text NOT NULL,
  finalized_slot sol_rewards.atomic_amount NOT NULL,message_hash text NOT NULL CHECK(message_hash ~ '^[a-f0-9]{64}$'),
  pre_lamports sol_rewards.atomic_amount NOT NULL,post_lamports sol_rewards.atomic_amount NOT NULL,
  credit_lamports sol_rewards.atomic_amount NOT NULL,
  evidence_hash text NOT NULL CHECK(evidence_hash ~ '^[a-f0-9]{64}$'),evidence jsonb NOT NULL,
  PRIMARY KEY(worker_address,signature),CHECK(post_lamports-pre_lamports=credit_lamports)
);
CREATE TABLE sol_rewards.cash_receipt_bindings (
  receipt_id uuid PRIMARY KEY REFERENCES sol_rewards.funding_certificates(receipt_id),
  worker_address text NOT NULL,signature text NOT NULL,amount_lamports sol_rewards.atomic_amount NOT NULL CHECK(amount_lamports>0),
  proof_hash text NOT NULL CHECK(proof_hash ~ '^[a-f0-9]{64}$'),
  funding_assessment_hash text NOT NULL CHECK(funding_assessment_hash ~ '^[a-f0-9]{64}$'),
  FOREIGN KEY(worker_address,signature) REFERENCES sol_rewards.cash_transactions(worker_address,signature)
);
CREATE TABLE sol_rewards.cash_operating_seeds (
  worker_address text NOT NULL,signature text NOT NULL,request_id uuid NOT NULL UNIQUE,
  amount_lamports sol_rewards.atomic_amount NOT NULL CHECK(amount_lamports>0),evidence_hash text NOT NULL CHECK(evidence_hash ~ '^[a-f0-9]{64}$'),evidence jsonb NOT NULL,
  PRIMARY KEY(worker_address,signature),FOREIGN KEY(worker_address,signature) REFERENCES sol_rewards.cash_transactions(worker_address,signature)
);
CREATE INDEX cash_receipts_by_worker_signature ON sol_rewards.cash_receipt_bindings(worker_address,signature);
CREATE FUNCTION sol_rewards.bound_cash_credit() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE available numeric; claimed numeric;
BEGIN
  SELECT credit_lamports INTO available FROM sol_rewards.cash_transactions WHERE worker_address=NEW.worker_address AND signature=NEW.signature FOR UPDATE;
  SELECT coalesce(sum(amount_lamports),0) INTO claimed FROM (
    SELECT amount_lamports FROM sol_rewards.cash_receipt_bindings WHERE worker_address=NEW.worker_address AND signature=NEW.signature
    UNION ALL SELECT amount_lamports FROM sol_rewards.cash_operating_seeds WHERE worker_address=NEW.worker_address AND signature=NEW.signature
  ) entries;
  IF claimed+NEW.amount_lamports>available THEN RAISE EXCEPTION 'CASH_CREDIT_OVERCLAIM' USING ERRCODE='23514'; END IF;
  IF TG_TABLE_NAME='cash_receipt_bindings' THEN
  IF NOT EXISTS (
    SELECT 1 FROM sol_rewards.receipts r JOIN sol_rewards.distribution_proofs p ON p.worker_receipt_id=r.receipt_id
    JOIN sol_rewards.funding_certificates f ON f.receipt_id=r.receipt_id AND f.assessment_hash=NEW.funding_assessment_hash
    JOIN sol_rewards.cash_transactions c ON c.worker_address=r.recipient AND c.signature=r.signature
    WHERE r.receipt_id=NEW.receipt_id AND r.recipient=NEW.worker_address AND r.signature=NEW.signature AND r.amount_lamports=NEW.amount_lamports
      AND r.evidence_hash=NEW.proof_hash AND p.evidence->>'messageHash'=c.message_hash AND r.finalized_slot=c.finalized_slot
  ) THEN RAISE EXCEPTION 'CASH_RECEIPT_PROOF_REQUIRED' USING ERRCODE='23514'; END IF;
  END IF;
  RETURN NEW;
END; $$;
CREATE TRIGGER bounded_cash_receipt BEFORE INSERT ON sol_rewards.cash_receipt_bindings FOR EACH ROW EXECUTE FUNCTION sol_rewards.bound_cash_credit();
CREATE TRIGGER bounded_cash_seed BEFORE INSERT ON sol_rewards.cash_operating_seeds FOR EACH ROW EXECUTE FUNCTION sol_rewards.bound_cash_credit();
CREATE TABLE sol_rewards.cash_reservations (
  reservation_id uuid PRIMARY KEY,worker_address text NOT NULL REFERENCES sol_rewards.cash_workers(worker_address),
  source_mint text NOT NULL,policy_hash text NOT NULL REFERENCES sol_rewards.policies(policy_hash),
  purpose text NOT NULL CHECK(purpose IN ('official','child','collection')),
  principal_lamports sol_rewards.atomic_amount NOT NULL,fee_ceiling_lamports sol_rewards.atomic_amount NOT NULL CHECK(fee_ceiling_lamports>0),
  rent_ceiling_lamports sol_rewards.atomic_amount NOT NULL,
  target_mint text,request_hash text NOT NULL CHECK(request_hash ~ '^[a-f0-9]{64}$'),
  snapshot_hash text NOT NULL CHECK(snapshot_hash ~ '^[a-f0-9]{64}$'),snapshot jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK((purpose='collection' AND principal_lamports=0 AND target_mint IS NULL) OR (purpose IN ('official','child') AND principal_lamports>0 AND target_mint IS NOT NULL))
);
CREATE TABLE sol_rewards.cash_reservation_state (
  reservation_id uuid PRIMARY KEY REFERENCES sol_rewards.cash_reservations(reservation_id),
  status text NOT NULL DEFAULT 'reserved' CHECK(status IN ('reserved','frozen','cancelled'))
);
CREATE INDEX cash_reservations_by_worker ON sol_rewards.cash_reservations(worker_address);
CREATE FUNCTION sol_rewards.enforce_cash_reservation_transition() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.reservation_id<>OLD.reservation_id OR (NEW.status<>OLD.status AND OLD.status<>'reserved') THEN
    RAISE EXCEPTION 'CASH_STATE_TRANSITION' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END; $$;
CREATE TRIGGER immutable_terminal_state BEFORE UPDATE ON sol_rewards.cash_reservation_state
  FOR EACH ROW EXECUTE FUNCTION sol_rewards.enforce_cash_reservation_transition();
CREATE TRIGGER preserve_cash_state BEFORE DELETE OR TRUNCATE ON sol_rewards.cash_reservation_state
  FOR EACH STATEMENT EXECUTE FUNCTION sol_rewards.reject_history_change();
DO $$ DECLARE relation text; BEGIN
  FOREACH relation IN ARRAY ARRAY['cash_workers','cash_history_items','cash_transactions','cash_receipt_bindings','cash_operating_seeds','cash_reservations'] LOOP
    EXECUTE format('CREATE TRIGGER immutable_history BEFORE UPDATE OR DELETE OR TRUNCATE ON sol_rewards.%I FOR EACH STATEMENT EXECUTE FUNCTION sol_rewards.reject_history_change()',relation);
  END LOOP;
END; $$;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA sol_rewards FROM PUBLIC;
REVOKE ALL ON sol_rewards.cash_workers,sol_rewards.cash_cursors,sol_rewards.cash_history_items,sol_rewards.cash_transactions,
  sol_rewards.cash_receipt_bindings,sol_rewards.cash_operating_seeds,sol_rewards.cash_reservations,sol_rewards.cash_reservation_state FROM PUBLIC;
CREATE VIEW sol_rewards.public_cash_reservations AS
SELECT r.source_mint,r.purpose,r.target_mint,r.principal_lamports::text,r.fee_ceiling_lamports::text,r.rent_ceiling_lamports::text,s.status,
  r.created_at,false AS executable FROM sol_rewards.cash_reservations r JOIN sol_rewards.cash_reservation_state s USING(reservation_id);
