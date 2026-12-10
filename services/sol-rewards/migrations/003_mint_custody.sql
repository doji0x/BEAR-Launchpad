-- Additive P3 migration. Apply after 002, once, with the migration owner.
-- No seed, private key, wrapping key or encrypted secret is stored in SQL.
CREATE TABLE sol_rewards.mint_inventory (
  source_mint text PRIMARY KEY CHECK (right(source_mint,4) = 'BULL'),
  key_handle uuid NOT NULL UNIQUE,
  envelope_hash text NOT NULL CHECK (envelope_hash ~ '^[a-f0-9]{64}$'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE sol_rewards.mint_reservations (
  request_id uuid PRIMARY KEY,
  source_mint text NOT NULL UNIQUE REFERENCES sol_rewards.mint_inventory(source_mint),
  cluster text NOT NULL DEFAULT 'mainnet-beta' CHECK (cluster = 'mainnet-beta'),
  actor_ref text NOT NULL CHECK (actor_ref ~ '^[a-f0-9]{64}$'),
  wallet_address text NOT NULL,
  policy_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL CHECK (expires_at > created_at),
  FOREIGN KEY (cluster,source_mint,policy_hash) REFERENCES sol_rewards.coins(cluster,source_mint,policy_hash),
  UNIQUE (request_id,source_mint,actor_ref,policy_hash)
);
CREATE INDEX mint_reservations_actor ON sol_rewards.mint_reservations(actor_ref,created_at);
CREATE TABLE sol_rewards.mint_signing_intents (
  request_id uuid PRIMARY KEY REFERENCES sol_rewards.mint_reservations(request_id),
  source_mint text NOT NULL UNIQUE REFERENCES sol_rewards.mint_inventory(source_mint),
  message_hash text NOT NULL CHECK (message_hash ~ '^[a-f0-9]{64}$'),
  wallet_transaction_base64 text NOT NULL CHECK (length(wallet_transaction_base64) BETWEEN 1 AND 1644),
  wallet_transaction_hash text NOT NULL CHECK (wallet_transaction_hash ~ '^[a-f0-9]{64}$'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (request_id,source_mint,message_hash)
);
CREATE TABLE sol_rewards.launch_signed_transactions (
  request_id uuid PRIMARY KEY,
  source_mint text NOT NULL UNIQUE,
  message_hash text NOT NULL,
  signature text NOT NULL UNIQUE,
  transaction_base64 text NOT NULL CHECK (length(transaction_base64) BETWEEN 1 AND 1644),
  transaction_hash text NOT NULL CHECK (transaction_hash ~ '^[a-f0-9]{64}$'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (request_id,source_mint,message_hash) REFERENCES sol_rewards.mint_signing_intents(request_id,source_mint,message_hash)
);
CREATE TABLE sol_rewards.launch_submission_state (
  request_id uuid PRIMARY KEY REFERENCES sol_rewards.launch_signed_transactions(request_id),
  outcome text NOT NULL DEFAULT 'pending' CHECK (outcome IN ('pending','quarantined','finalized')),
  available_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  lease_owner uuid,
  lease_epoch bigint NOT NULL DEFAULT 0 CHECK (lease_epoch >= 0),
  lease_until timestamptz,
  attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  CHECK ((lease_owner IS NULL) = (lease_until IS NULL))
);
CREATE INDEX pending_launch_submissions ON sol_rewards.launch_submission_state(available_at,request_id) WHERE outcome = 'pending';
CREATE TABLE sol_rewards.launch_observations (
  observation_id uuid PRIMARY KEY,
  request_id uuid NOT NULL REFERENCES sol_rewards.launch_signed_transactions(request_id),
  lease_epoch bigint NOT NULL CHECK (lease_epoch > 0),
  code text NOT NULL CHECK (code IN ('SUBMISSION_ATTEMPTED','SUBMISSION_ACCEPTED','SUBMISSION_UNKNOWN','WAIT_FINALITY','READ_UNAVAILABLE','EXPIRED_UNRESOLVED','CHAIN_FAILURE','LOCK_NOT_VERIFIED','PROGRAM_OR_STATE_CHANGED','RETRY_LIMIT','FINALIZED')),
  evidence_hash text CHECK (evidence_hash ~ '^[a-f0-9]{64}$'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX launch_observations_request ON sol_rewards.launch_observations(request_id,created_at);
CREATE TABLE sol_rewards.mint_lifecycle (
  source_mint text PRIMARY KEY REFERENCES sol_rewards.mint_inventory(source_mint),
  phase text NOT NULL DEFAULT 'available' CHECK (phase IN ('available','reserved','prepared','signing','signed','quarantined','finalized','retired')),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX available_mint_inventory ON sol_rewards.mint_lifecycle(source_mint) WHERE phase = 'available';

-- Old P2 approvals remain readable/verifiable. Every NEW approval must be bound
-- to an unexpired inventory reservation. No unreserved legacy call may sign.
CREATE FUNCTION sol_rewards.require_mint_reservation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM sol_rewards.mint_reservations r WHERE r.request_id=NEW.request_id
    AND r.source_mint=NEW.source_mint AND r.actor_ref=NEW.actor_ref AND r.policy_hash=NEW.policy_hash
    AND r.wallet_address=NEW.intent->>'walletAddress' AND r.expires_at>clock_timestamp()) THEN
    RAISE EXCEPTION 'MINT_RESERVATION_REQUIRED' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER mint_reservation_required BEFORE INSERT ON sol_rewards.launch_approvals
  FOR EACH ROW EXECUTE FUNCTION sol_rewards.require_mint_reservation();

CREATE FUNCTION sol_rewards.require_signing_approval() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM sol_rewards.launch_approvals a JOIN sol_rewards.mint_reservations r USING(request_id)
    WHERE a.request_id=NEW.request_id AND a.source_mint=NEW.source_mint AND a.message_hash=NEW.message_hash
      AND r.source_mint=NEW.source_mint AND r.actor_ref=a.actor_ref AND r.policy_hash=a.policy_hash
      AND r.wallet_address=a.intent->>'walletAddress') THEN
    RAISE EXCEPTION 'MINT_SIGNING_APPROVAL_REQUIRED' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER mint_signing_approval_required BEFORE INSERT ON sol_rewards.mint_signing_intents
  FOR EACH ROW EXECUTE FUNCTION sol_rewards.require_signing_approval();

CREATE FUNCTION sol_rewards.enforce_mint_transition() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='INSERT' THEN
    IF NEW.phase <> 'available' THEN RAISE EXCEPTION 'INVALID_INITIAL_MINT_PHASE'; END IF;
  ELSE
    IF NEW.source_mint<>OLD.source_mint OR NOT (
      NEW.phase=OLD.phase OR
      (OLD.phase='available' AND NEW.phase='reserved') OR
      (OLD.phase='reserved' AND NEW.phase IN ('prepared','quarantined','retired')) OR
      (OLD.phase='prepared' AND NEW.phase IN ('signing','quarantined','retired')) OR
      (OLD.phase='signing' AND NEW.phase IN ('signed','quarantined')) OR
      (OLD.phase='signed' AND NEW.phase IN ('quarantined','finalized')) OR
      (OLD.phase='quarantined' AND NEW.phase IN ('finalized','retired'))
    ) THEN RAISE EXCEPTION 'INVALID_MINT_PHASE_TRANSITION'; END IF;
  END IF;
  CASE NEW.phase
    WHEN 'reserved' THEN IF NOT EXISTS(SELECT 1 FROM sol_rewards.mint_reservations WHERE source_mint=NEW.source_mint) THEN RAISE EXCEPTION 'MINT_RESERVATION_REQUIRED'; END IF;
    WHEN 'prepared' THEN IF NOT EXISTS(SELECT 1 FROM sol_rewards.launch_approvals WHERE source_mint=NEW.source_mint) THEN RAISE EXCEPTION 'MINT_APPROVAL_REQUIRED'; END IF;
    WHEN 'signing' THEN IF NOT EXISTS(SELECT 1 FROM sol_rewards.mint_signing_intents WHERE source_mint=NEW.source_mint) THEN RAISE EXCEPTION 'MINT_SIGNING_INTENT_REQUIRED'; END IF;
    WHEN 'signed' THEN IF NOT EXISTS(SELECT 1 FROM sol_rewards.launch_signed_transactions WHERE source_mint=NEW.source_mint) THEN RAISE EXCEPTION 'SIGNED_LAUNCH_REQUIRED'; END IF;
    WHEN 'finalized' THEN IF NOT EXISTS(SELECT 1 FROM sol_rewards.launch_lock_proofs WHERE source_mint=NEW.source_mint) THEN RAISE EXCEPTION 'REWARD_LOCK_PROOF_REQUIRED'; END IF;
    WHEN 'retired' THEN IF EXISTS(SELECT 1 FROM sol_rewards.mint_signing_intents WHERE source_mint=NEW.source_mint) THEN RAISE EXCEPTION 'SIGNED_MINT_RECONCILIATION_REQUIRED'; END IF;
    ELSE NULL;
  END CASE;
  NEW.updated_at=clock_timestamp();
  RETURN NEW;
END;
$$;
CREATE TRIGGER valid_mint_transition BEFORE INSERT OR UPDATE ON sol_rewards.mint_lifecycle
  FOR EACH ROW EXECUTE FUNCTION sol_rewards.enforce_mint_transition();
CREATE FUNCTION sol_rewards.require_submission_proof() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.outcome='finalized' THEN
    IF NOT EXISTS(SELECT 1 FROM sol_rewards.launch_lock_proofs p
      JOIN sol_rewards.launch_signed_transactions t USING(request_id) WHERE p.request_id=NEW.request_id AND p.signature=t.signature) THEN
      RAISE EXCEPTION 'REWARD_LOCK_PROOF_REQUIRED';
    END IF;
  END IF;
  IF TG_OP='UPDATE' AND (NEW.request_id<>OLD.request_id OR
    (OLD.outcome='finalized' AND NEW.outcome<>'finalized') OR
    (OLD.outcome='quarantined' AND NEW.outcome='pending')) THEN RAISE EXCEPTION 'INVALID_SUBMISSION_TRANSITION'; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER valid_submission_proof BEFORE INSERT OR UPDATE ON sol_rewards.launch_submission_state
  FOR EACH ROW EXECUTE FUNCTION sol_rewards.require_submission_proof();

DO $$ DECLARE relation text; BEGIN
  FOREACH relation IN ARRAY ARRAY['mint_inventory','mint_reservations','mint_signing_intents','launch_signed_transactions','launch_observations'] LOOP
    EXECUTE format('CREATE TRIGGER immutable_history BEFORE UPDATE OR DELETE OR TRUNCATE ON sol_rewards.%I FOR EACH STATEMENT EXECUTE FUNCTION sol_rewards.reject_history_change()',relation);
  END LOOP;
  FOREACH relation IN ARRAY ARRAY['mint_lifecycle','launch_submission_state'] LOOP
    EXECUTE format('CREATE TRIGGER preserve_state BEFORE DELETE OR TRUNCATE ON sol_rewards.%I FOR EACH STATEMENT EXECUTE FUNCTION sol_rewards.reject_history_change()',relation);
  END LOOP;
END; $$;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA sol_rewards FROM PUBLIC;
REVOKE ALL ON sol_rewards.mint_inventory,sol_rewards.mint_reservations,sol_rewards.mint_signing_intents,
  sol_rewards.launch_signed_transactions,sol_rewards.launch_submission_state,sol_rewards.launch_observations,sol_rewards.mint_lifecycle FROM PUBLIC;
