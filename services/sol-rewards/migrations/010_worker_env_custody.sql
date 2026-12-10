-- This table contains signed authorizations, never private keys. It is private
-- to the worker signer and must be restored together with approvals/intents.
CREATE TABLE sol_rewards.worker_custody_signatures (
  attempt_id uuid PRIMARY KEY REFERENCES sol_rewards.worker_signing_intents(attempt_id),
  worker_address text NOT NULL,
  message_hash text NOT NULL CHECK(message_hash ~ '^[a-f0-9]{64}$'),
  signature text NOT NULL UNIQUE CHECK(signature ~ '^[1-9A-HJ-NP-Za-km-z]{64,88}$'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE FUNCTION sol_rewards.bound_worker_custody_signature() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
  IF NOT EXISTS(SELECT 1 FROM sol_rewards.worker_approvals a
    JOIN sol_rewards.worker_signing_intents i USING(attempt_id)
    JOIN sol_rewards.worker_attempt_state t USING(attempt_id)
    JOIN sol_rewards.cash_reservation_state s USING(reservation_id)
    WHERE a.attempt_id=NEW.attempt_id AND a.worker_address=NEW.worker_address
      AND a.message_hash=NEW.message_hash AND i.message_hash=NEW.message_hash
      AND t.outcome='signing' AND s.status='frozen')
    THEN RAISE EXCEPTION 'WORKER_CUSTODY_APPROVAL_REQUIRED' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END; $$;
CREATE TRIGGER bounded_worker_custody_signature BEFORE INSERT ON sol_rewards.worker_custody_signatures
  FOR EACH ROW EXECUTE FUNCTION sol_rewards.bound_worker_custody_signature();
CREATE TRIGGER immutable_history BEFORE UPDATE OR DELETE OR TRUNCATE ON sol_rewards.worker_custody_signatures
  FOR EACH STATEMENT EXECUTE FUNCTION sol_rewards.reject_history_change();
REVOKE ALL ON sol_rewards.worker_custody_signatures FROM PUBLIC;
REVOKE ALL ON FUNCTION sol_rewards.bound_worker_custody_signature() FROM PUBLIC;
