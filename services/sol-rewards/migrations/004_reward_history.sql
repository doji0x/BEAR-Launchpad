-- Apply once, after 003, as migration owner. Receipt credits now require a
-- matching authenticated distribution proof in the SAME database transaction.
CREATE TABLE sol_rewards.distribution_proofs (
  cluster text NOT NULL CHECK (cluster='mainnet-beta'),
  source_mint text NOT NULL,
  signature text NOT NULL,
  instruction_path text NOT NULL,
  policy_hash text NOT NULL,
  finalized_slot sol_rewards.atomic_amount NOT NULL CHECK (finalized_slot > 0),
  treasury_lamports sol_rewards.atomic_amount NOT NULL,
  worker_lamports sol_rewards.atomic_amount NOT NULL,
  worker_receipt_id uuid UNIQUE REFERENCES sol_rewards.receipts(receipt_id),
  evidence_hash text NOT NULL CHECK (evidence_hash ~ '^[a-f0-9]{64}$'),
  evidence jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (cluster,signature,instruction_path,source_mint),
  FOREIGN KEY (cluster,source_mint,policy_hash) REFERENCES sol_rewards.coins(cluster,source_mint,policy_hash),
  CHECK ((worker_lamports > 0) = (worker_receipt_id IS NOT NULL)),
  CHECK ((evidence->>'fundingProvenance'='unverified' AND evidence->>'spendable'='false') IS TRUE)
);
CREATE FUNCTION sol_rewards.require_distribution_proof() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM sol_rewards.distribution_proofs d WHERE
    d.worker_receipt_id=NEW.receipt_id AND d.cluster=NEW.cluster AND d.source_mint=NEW.source_mint
    AND d.signature=NEW.signature AND d.instruction_path=NEW.instruction_path AND d.policy_hash=NEW.policy_hash
    AND d.finalized_slot=NEW.finalized_slot AND d.worker_lamports=NEW.amount_lamports AND d.evidence_hash=NEW.evidence_hash
    AND d.evidence->>'workerRecipient'=NEW.recipient
  ) THEN RAISE EXCEPTION 'DISTRIBUTION_PROOF_REQUIRED' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END;
$$;
CREATE CONSTRAINT TRIGGER distribution_proof_required AFTER INSERT ON sol_rewards.receipts
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION sol_rewards.require_distribution_proof();

CREATE TABLE sol_rewards.reward_cursors (
  cluster text NOT NULL CHECK (cluster='mainnet-beta'), source_mint text NOT NULL,
  checkpoint_signature text NOT NULL, checkpoint_slot sol_rewards.atomic_amount NOT NULL,
  revision bigint NOT NULL DEFAULT 0 CHECK (revision >= 0),
  phase text NOT NULL DEFAULT 'reading' CHECK (phase IN ('reading','applying')),
  scan_id uuid, head_signature text, head_slot sol_rewards.atomic_amount,
  before_signature text, before_slot sol_rewards.atomic_amount,
  next_ordinal bigint NOT NULL DEFAULT 0 CHECK (next_ordinal >= 0),
  PRIMARY KEY (cluster,source_mint),
  FOREIGN KEY (cluster,source_mint) REFERENCES sol_rewards.launch_lock_proofs(cluster,source_mint),
  CHECK ((scan_id IS NULL) = (head_signature IS NULL)),
  CHECK ((head_signature IS NULL) = (head_slot IS NULL)),
  CHECK ((before_signature IS NULL) = (before_slot IS NULL)),
  CHECK (scan_id IS NOT NULL OR (before_signature IS NULL AND next_ordinal=0 AND phase='reading'))
);
CREATE TABLE sol_rewards.reward_history_items (
  scan_id uuid NOT NULL, ordinal bigint NOT NULL CHECK (ordinal >= 0),
  cluster text NOT NULL CHECK (cluster='mainnet-beta'), source_mint text NOT NULL,
  signature text NOT NULL, finalized_slot sol_rewards.atomic_amount NOT NULL CHECK (finalized_slot > 0),
  listed_failed boolean NOT NULL,
  PRIMARY KEY (scan_id,ordinal), UNIQUE (scan_id,signature),
  FOREIGN KEY (cluster,source_mint) REFERENCES sol_rewards.coins(cluster,source_mint)
);
CREATE TABLE sol_rewards.reward_history_results (
  scan_id uuid NOT NULL, ordinal bigint NOT NULL,
  outcome text NOT NULL CHECK (outcome IN ('failed','irrelevant','distributed')),
  message_hash text NOT NULL CHECK (message_hash ~ '^[a-f0-9]{64}$'),
  distribution_count integer NOT NULL CHECK (distribution_count >= 0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (scan_id,ordinal),
  FOREIGN KEY (scan_id,ordinal) REFERENCES sol_rewards.reward_history_items(scan_id,ordinal)
);
CREATE INDEX reward_history_pending ON sol_rewards.reward_history_items(scan_id,ordinal DESC);
DO $$ DECLARE relation text; BEGIN
  FOREACH relation IN ARRAY ARRAY['distribution_proofs','reward_history_items','reward_history_results'] LOOP
    EXECUTE format('CREATE TRIGGER immutable_history BEFORE UPDATE OR DELETE OR TRUNCATE ON sol_rewards.%I FOR EACH STATEMENT EXECUTE FUNCTION sol_rewards.reject_history_change()',relation);
  END LOOP;
END; $$;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA sol_rewards FROM PUBLIC;
REVOKE ALL ON sol_rewards.distribution_proofs, sol_rewards.reward_cursors,
  sol_rewards.reward_history_items, sol_rewards.reward_history_results FROM PUBLIC;

-- The indexer can read its immutable policy/launch anchor without wallet
-- authorizations, signed transaction bytes, mint key handles or custody access.
CREATE VIEW sol_rewards.reward_sources AS
SELECT l.cluster,l.source_mint,l.policy_hash,l.signature AS launch_signature,l.finalized_slot::text AS launch_slot,
  l.sharing_config,a.intent,a.program_pins,p.manifest
FROM sol_rewards.launch_lock_proofs l JOIN sol_rewards.launch_approvals a USING (request_id)
JOIN sol_rewards.policies p ON p.policy_hash=l.policy_hash
JOIN sol_rewards.coin_state s ON s.cluster=l.cluster AND s.source_mint=l.source_mint
WHERE s.lock_verified;
CREATE VIEW sol_rewards.public_distributions AS
SELECT cluster,source_mint,signature,instruction_path,policy_hash,finalized_slot::text,
  treasury_lamports::text,worker_lamports::text,evidence_hash,
  evidence->>'reportedDistributedLamports' AS reported_distributed_lamports,
  evidence->>'residualLamports' AS residual_lamports,
  evidence->>'fundingProvenance' AS funding_provenance, false AS spendable
FROM sol_rewards.distribution_proofs;
