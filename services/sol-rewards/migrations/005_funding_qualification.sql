-- Conservative same-transaction creator-sweep qualification. No cash
-- reservations or spending capability is granted by this migration.
CREATE TABLE sol_rewards.funding_assessments (
  assessment_hash text PRIMARY KEY CHECK (assessment_hash ~ '^[a-f0-9]{64}$'),
  receipt_id uuid NOT NULL REFERENCES sol_rewards.receipts(receipt_id),
  qualified_worker_lamports sol_rewards.atomic_amount NOT NULL,
  method text NOT NULL CHECK (method='atomic-creator-sweeps/v1'),
  evidence jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (assessment_hash,receipt_id,qualified_worker_lamports),
  CHECK ((evidence->>'method'=method AND evidence->>'spendable'='false'
    AND (evidence->>'qualifiedWorkerLamports')::numeric=qualified_worker_lamports) IS TRUE)
);
-- Held observations may later gain more complete evidence. A positive
-- certificate is issued at most once, never silently replaced/increased.
CREATE TABLE sol_rewards.funding_certificates (
  receipt_id uuid PRIMARY KEY REFERENCES sol_rewards.receipts(receipt_id),
  assessment_hash text NOT NULL,
  qualified_worker_lamports sol_rewards.atomic_amount NOT NULL CHECK (qualified_worker_lamports > 0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (assessment_hash,receipt_id,qualified_worker_lamports)
    REFERENCES sol_rewards.funding_assessments(assessment_hash,receipt_id,qualified_worker_lamports)
);
CREATE FUNCTION sol_rewards.bound_funding_certificate() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM sol_rewards.receipts r JOIN sol_rewards.funding_assessments a ON a.receipt_id=r.receipt_id
    WHERE r.receipt_id=NEW.receipt_id AND a.assessment_hash=NEW.assessment_hash
    AND NEW.qualified_worker_lamports<=r.amount_lamports
    AND a.evidence->>'payoutEvidenceHash'=r.evidence_hash
    AND a.evidence->>'sourceMint'=r.source_mint AND a.evidence->>'policyHash'=r.policy_hash
    AND a.evidence->>'signature'=r.signature AND a.evidence->>'instructionPath'=r.instruction_path
  ) THEN RAISE EXCEPTION 'FUNDING_CERTIFICATE_OUT_OF_BOUNDS' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END; $$;
CREATE TRIGGER bounded_funding BEFORE INSERT ON sol_rewards.funding_certificates
  FOR EACH ROW EXECUTE FUNCTION sol_rewards.bound_funding_certificate();
CREATE TABLE sol_rewards.qualified_coin_state (
  cluster text NOT NULL CHECK (cluster='mainnet-beta'), source_mint text NOT NULL,
  worker_qualified sol_rewards.atomic_amount NOT NULL DEFAULT 0,
  rounding_dust smallint NOT NULL DEFAULT 0 CHECK (rounding_dust BETWEEN 0 AND 2),
  PRIMARY KEY (cluster,source_mint),
  FOREIGN KEY (cluster,source_mint) REFERENCES sol_rewards.coins(cluster,source_mint)
);
CREATE TABLE sol_rewards.qualified_ledger_entries (
  entry_id uuid PRIMARY KEY,
  receipt_id uuid NOT NULL REFERENCES sol_rewards.funding_certificates(receipt_id),
  purpose text NOT NULL CHECK (purpose IN ('official','child','operations')),
  amount_lamports sol_rewards.atomic_amount NOT NULL CHECK (amount_lamports > 0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (receipt_id,purpose)
);
DO $$ DECLARE relation text; BEGIN
  FOREACH relation IN ARRAY ARRAY['funding_assessments','funding_certificates','qualified_ledger_entries'] LOOP
    EXECUTE format('CREATE TRIGGER immutable_history BEFORE UPDATE OR DELETE OR TRUNCATE ON sol_rewards.%I FOR EACH STATEMENT EXECUTE FUNCTION sol_rewards.reject_history_change()',relation);
  END LOOP;
END; $$;
REVOKE ALL ON sol_rewards.funding_assessments,sol_rewards.funding_certificates,
  sol_rewards.qualified_coin_state,sol_rewards.qualified_ledger_entries FROM PUBLIC;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA sol_rewards FROM PUBLIC;
CREATE VIEW sol_rewards.public_funding AS
SELECT r.cluster,r.source_mint,r.signature,r.instruction_path,r.policy_hash,
  r.amount_lamports::text AS observed_worker_lamports,
  coalesce(c.qualified_worker_lamports,0)::text AS qualified_worker_lamports,
  (r.amount_lamports-coalesce(c.qualified_worker_lamports,0))::text AS held_worker_lamports,
  coalesce(sum(l.amount_lamports) FILTER(WHERE l.purpose='official'),0)::text AS qualified_official_lamports,
  coalesce(sum(l.amount_lamports) FILTER(WHERE l.purpose='child'),0)::text AS qualified_child_lamports,
  coalesce(sum(l.amount_lamports) FILTER(WHERE l.purpose='operations'),0)::text AS qualified_operations_lamports,
  false AS spendable
FROM sol_rewards.receipts r LEFT JOIN sol_rewards.funding_certificates c USING(receipt_id)
LEFT JOIN sol_rewards.qualified_ledger_entries l USING(receipt_id)
GROUP BY r.receipt_id,c.receipt_id;
