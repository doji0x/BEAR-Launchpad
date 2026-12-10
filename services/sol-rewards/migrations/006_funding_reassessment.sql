-- Re-read held receipts without rewinding an indexing cursor. No signing,
-- payment or positive-certificate replacement capability is added here.
CREATE TABLE sol_rewards.funding_reassessment_jobs (
  receipt_id uuid PRIMARY KEY REFERENCES sol_rewards.receipts(receipt_id),
  state text NOT NULL DEFAULT 'ready' CHECK (state IN ('ready','leased','waiting','blocked','complete')),
  lease_epoch bigint NOT NULL DEFAULT 0 CHECK (lease_epoch >= 0),
  attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count BETWEEN 0 AND 5),
  lease_until timestamptz,
  retry_after timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK ((state='leased') = (lease_until IS NOT NULL))
);
CREATE INDEX funding_reassessment_due ON sol_rewards.funding_reassessment_jobs(state,retry_after,receipt_id);
CREATE TABLE sol_rewards.funding_reassessment_requests (
  request_id uuid PRIMARY KEY,
  receipt_id uuid NOT NULL REFERENCES sol_rewards.funding_reassessment_jobs(receipt_id),
  requested_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
ALTER TABLE sol_rewards.funding_assessments ADD UNIQUE(assessment_hash,receipt_id);
CREATE TABLE sol_rewards.funding_reassessment_attempts (
  receipt_id uuid NOT NULL REFERENCES sol_rewards.funding_reassessment_jobs(receipt_id),
  lease_epoch bigint NOT NULL CHECK (lease_epoch > 0),
  outcome text NOT NULL CHECK (outcome IN ('held','qualified','already_qualified','retry','blocked')),
  assessment_hash text,
  verification_reason text CHECK (verification_reason ~ '^[A-Z_]{1,80}$'),
  retry_class text CHECK (retry_class IN ('retry_rpc','repair_history','review_program','review_state','review_evidence','review_internal')),
  completed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (receipt_id,lease_epoch),
  FOREIGN KEY (assessment_hash,receipt_id) REFERENCES sol_rewards.funding_assessments(assessment_hash,receipt_id),
  CHECK ((outcome IN ('held','qualified','already_qualified')) = (assessment_hash IS NOT NULL)),
  CHECK ((verification_reason IS NULL) = (retry_class IS NULL)),
  CHECK ((outcome IN ('retry','blocked')) = (verification_reason IS NOT NULL AND retry_class IS NOT NULL))
);
DO $$ DECLARE relation text; BEGIN
  FOREACH relation IN ARRAY ARRAY['funding_reassessment_requests','funding_reassessment_attempts'] LOOP
    EXECUTE format('CREATE TRIGGER immutable_history BEFORE UPDATE OR DELETE OR TRUNCATE ON sol_rewards.%I FOR EACH STATEMENT EXECUTE FUNCTION sol_rewards.reject_history_change()',relation);
  END LOOP;
END; $$;
REVOKE ALL ON sol_rewards.funding_reassessment_jobs,sol_rewards.funding_reassessment_requests,
  sol_rewards.funding_reassessment_attempts FROM PUBLIC;
CREATE VIEW sol_rewards.public_funding_reassessment AS
SELECT r.cluster,r.source_mint,r.signature,r.instruction_path,j.state,j.attempt_count,
  j.retry_after, false AS spendable
FROM sol_rewards.funding_reassessment_jobs j JOIN sol_rewards.receipts r USING(receipt_id);
