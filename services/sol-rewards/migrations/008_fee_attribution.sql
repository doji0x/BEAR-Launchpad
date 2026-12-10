CREATE TABLE sol_rewards.fee_history_sources (
  source_mint text PRIMARY KEY,policy_hash text NOT NULL REFERENCES sol_rewards.policies(policy_hash),
  launch_slot sol_rewards.atomic_amount NOT NULL,accounts jsonb NOT NULL,floors jsonb NOT NULL,
  opening_hash text NOT NULL CHECK(opening_hash ~ '^[a-f0-9]{64}$'),opening_evidence jsonb NOT NULL
);
CREATE TABLE sol_rewards.fee_history_cursors (
  source_mint text PRIMARY KEY REFERENCES sol_rewards.fee_history_sources(source_mint),
  revision bigint NOT NULL DEFAULT 0,scan_id uuid NOT NULL,scan_slot sol_rewards.atomic_amount NOT NULL,streams jsonb NOT NULL,
  phase text NOT NULL DEFAULT 'reading' CHECK(phase IN ('reading','applying')),
  balances jsonb NOT NULL DEFAULT '{}',sequence bigint NOT NULL DEFAULT 0,
  evidence_hash text NOT NULL DEFAULT repeat('0',64)
);
CREATE TABLE sol_rewards.fee_history_items (
  source_mint text NOT NULL REFERENCES sol_rewards.fee_history_sources(source_mint),scan_id uuid NOT NULL,
  signature text NOT NULL,finalized_slot sol_rewards.atomic_amount NOT NULL,listed_failed boolean NOT NULL,
  PRIMARY KEY(source_mint,scan_id,signature)
);
CREATE INDEX fee_history_order ON sol_rewards.fee_history_items(source_mint,scan_id,finalized_slot);
CREATE TABLE sol_rewards.fee_history_steps (
  source_mint text NOT NULL REFERENCES sol_rewards.fee_history_sources(source_mint),sequence bigint NOT NULL,
  signature text NOT NULL,finalized_slot sol_rewards.atomic_amount NOT NULL,block_index integer NOT NULL CHECK(block_index>=0),
  previous_hash text NOT NULL,step_hash text NOT NULL CHECK(step_hash ~ '^[a-f0-9]{64}$'),evidence jsonb NOT NULL,
  PRIMARY KEY(source_mint,sequence),UNIQUE(source_mint,signature),UNIQUE(source_mint,step_hash)
);
CREATE TABLE sol_rewards.historical_funding_certificates (
  receipt_id uuid PRIMARY KEY REFERENCES sol_rewards.receipts(receipt_id),source_mint text NOT NULL,
  step_hash text NOT NULL,qualified_worker_lamports sol_rewards.atomic_amount NOT NULL,
  payout_hash text NOT NULL,certificate_hash text NOT NULL CHECK(certificate_hash ~ '^[a-f0-9]{64}$'),evidence jsonb NOT NULL,
  FOREIGN KEY(source_mint,step_hash) REFERENCES sol_rewards.fee_history_steps(source_mint,step_hash)
);
CREATE FUNCTION sol_rewards.bound_historical_certificate() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM sol_rewards.receipts r JOIN sol_rewards.fee_history_steps s
    ON s.source_mint=r.source_mint AND s.signature=r.signature AND s.step_hash=NEW.step_hash
    WHERE r.receipt_id=NEW.receipt_id AND r.source_mint=NEW.source_mint AND r.evidence_hash=NEW.payout_hash
      AND NEW.qualified_worker_lamports<=r.amount_lamports AND r.finalized_slot=s.finalized_slot
      AND EXISTS(SELECT 1 FROM jsonb_array_elements(s.evidence->'replay'->'qualifications') q
        WHERE q->>'payoutEvidenceHash'=r.evidence_hash AND q->>'instructionPath'=r.instruction_path
          AND (q->>'qualifiedWorkerLamports')::numeric=NEW.qualified_worker_lamports))
    THEN RAISE EXCEPTION 'HISTORICAL_CERTIFICATE_OUT_OF_BOUNDS' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END; $$;
CREATE TRIGGER bounded_historical_certificate BEFORE INSERT ON sol_rewards.historical_funding_certificates FOR EACH ROW EXECUTE FUNCTION sol_rewards.bound_historical_certificate();
CREATE TABLE sol_rewards.historical_cash_bindings (
  receipt_id uuid PRIMARY KEY REFERENCES sol_rewards.historical_funding_certificates(receipt_id),
  worker_address text NOT NULL,signature text NOT NULL,amount_lamports sol_rewards.atomic_amount NOT NULL,
  proof_hash text NOT NULL,certificate_hash text NOT NULL,
  FOREIGN KEY(worker_address,signature) REFERENCES sol_rewards.cash_transactions(worker_address,signature)
);
CREATE INDEX historical_cash_worker ON sol_rewards.historical_cash_bindings(worker_address,signature);
-- A second proof for a receipt is not a second cash credit. The two methods
-- consume the same receipt identity and the budget takes their maximum.
CREATE OR REPLACE FUNCTION sol_rewards.bound_cash_credit() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE available numeric; claimed numeric; added numeric;
BEGIN
  SELECT credit_lamports INTO available FROM sol_rewards.cash_transactions WHERE worker_address=NEW.worker_address AND signature=NEW.signature FOR UPDATE;
  SELECT coalesce(sum(amount_lamports),0) INTO claimed FROM (
    SELECT receipt_id,amount_lamports FROM sol_rewards.cash_receipt_bindings WHERE worker_address=NEW.worker_address AND signature=NEW.signature
    UNION SELECT receipt_id,amount_lamports FROM sol_rewards.historical_cash_bindings WHERE worker_address=NEW.worker_address AND signature=NEW.signature
  ) receipts;
  SELECT claimed+coalesce(sum(amount_lamports),0) INTO claimed FROM sol_rewards.cash_operating_seeds WHERE worker_address=NEW.worker_address AND signature=NEW.signature;
  added=NEW.amount_lamports;
  IF TG_TABLE_NAME<>'cash_operating_seeds' THEN
    IF EXISTS(SELECT 1 FROM sol_rewards.cash_receipt_bindings WHERE receipt_id=NEW.receipt_id UNION SELECT 1 FROM sol_rewards.historical_cash_bindings WHERE receipt_id=NEW.receipt_id) THEN added=0; END IF;
    IF NOT EXISTS(SELECT 1 FROM sol_rewards.receipts r JOIN sol_rewards.distribution_proofs p ON p.worker_receipt_id=r.receipt_id
      JOIN sol_rewards.cash_transactions c ON c.worker_address=r.recipient AND c.signature=r.signature
      WHERE r.receipt_id=NEW.receipt_id AND r.recipient=NEW.worker_address AND r.signature=NEW.signature AND r.amount_lamports=NEW.amount_lamports
      AND r.evidence_hash=NEW.proof_hash AND p.evidence->>'messageHash'=c.message_hash AND r.finalized_slot=c.finalized_slot)
      THEN RAISE EXCEPTION 'CASH_RECEIPT_PROOF_REQUIRED' USING ERRCODE='23514'; END IF;
    IF TG_TABLE_NAME='cash_receipt_bindings' THEN
      IF NOT EXISTS(SELECT 1 FROM sol_rewards.funding_certificates WHERE receipt_id=NEW.receipt_id AND assessment_hash=NEW.funding_assessment_hash)
        THEN RAISE EXCEPTION 'CASH_FUNDING_PROOF_REQUIRED' USING ERRCODE='23514'; END IF;
    ELSE
      IF NOT EXISTS(SELECT 1 FROM sol_rewards.historical_funding_certificates WHERE receipt_id=NEW.receipt_id AND certificate_hash=NEW.certificate_hash AND qualified_worker_lamports>0)
        THEN RAISE EXCEPTION 'CASH_FUNDING_PROOF_REQUIRED' USING ERRCODE='23514'; END IF;
    END IF;
  END IF;
  IF claimed+added>available THEN RAISE EXCEPTION 'CASH_CREDIT_OVERCLAIM' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END; $$;
CREATE TRIGGER bounded_historical_cash BEFORE INSERT ON sol_rewards.historical_cash_bindings FOR EACH ROW EXECUTE FUNCTION sol_rewards.bound_cash_credit();
CREATE VIEW sol_rewards.cash_verified_qualified AS
SELECT r.receipt_id,r.source_mint,r.recipient AS worker_address,max(e.amount) AS qualified_worker_lamports FROM sol_rewards.receipts r JOIN (
  SELECT f.receipt_id,f.qualified_worker_lamports AS amount FROM sol_rewards.funding_certificates f JOIN sol_rewards.cash_receipt_bindings b USING(receipt_id) WHERE f.assessment_hash=b.funding_assessment_hash
  UNION ALL SELECT f.receipt_id,f.qualified_worker_lamports FROM sol_rewards.historical_funding_certificates f JOIN sol_rewards.historical_cash_bindings b USING(receipt_id) WHERE f.certificate_hash=b.certificate_hash
) e USING(receipt_id) GROUP BY r.receipt_id;
CREATE VIEW sol_rewards.public_historical_funding AS SELECT r.source_mint,r.signature,r.instruction_path,
  greatest(coalesce(a.qualified_worker_lamports,0),h.qualified_worker_lamports)::text AS qualified_worker_lamports,
  (r.amount_lamports-greatest(coalesce(a.qualified_worker_lamports,0),h.qualified_worker_lamports))::text AS held_worker_lamports,
  false AS spendable FROM sol_rewards.historical_funding_certificates h JOIN sol_rewards.receipts r USING(receipt_id)
  LEFT JOIN sol_rewards.funding_certificates a USING(receipt_id);
DO $$ DECLARE relation text; BEGIN
  FOREACH relation IN ARRAY ARRAY['fee_history_sources','fee_history_items','fee_history_steps','historical_funding_certificates','historical_cash_bindings'] LOOP
    EXECUTE format('CREATE TRIGGER immutable_history BEFORE UPDATE OR DELETE OR TRUNCATE ON sol_rewards.%I FOR EACH STATEMENT EXECUTE FUNCTION sol_rewards.reject_history_change()',relation);
  END LOOP;
END; $$;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA sol_rewards FROM PUBLIC;
