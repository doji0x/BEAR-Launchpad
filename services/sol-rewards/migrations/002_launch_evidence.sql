-- Apply after 001 with the migration owner. No chain access or signing.
-- One approved creation attempt per mint in P2. Expiry/replacement requires the
-- explicit mint reservation and reconciliation lifecycle planned for P3.
CREATE TABLE sol_rewards.launch_approvals (
  request_id uuid PRIMARY KEY,
  cluster text NOT NULL CHECK (cluster = 'mainnet-beta'),
  source_mint text NOT NULL,
  policy_hash text NOT NULL,
  intent_hash text NOT NULL CHECK (intent_hash ~ '^[a-f0-9]{64}$'),
  actor_ref text NOT NULL CHECK (actor_ref ~ '^[a-f0-9]{64}$'),
  challenge_id uuid NOT NULL UNIQUE,
  challenge jsonb NOT NULL,
  authorization_signature text NOT NULL CHECK (authorization_signature ~ '^[A-Za-z0-9+/]{86}==$'),
  authorization_hash text NOT NULL CHECK (authorization_hash ~ '^[a-f0-9]{64}$'),
  intent jsonb NOT NULL,
  stage text NOT NULL CHECK (stage IN ('create_lock', 'create_lock_buy')),
  message_base64 text NOT NULL CHECK (length(message_base64) BETWEEN 1 AND 1644),
  message_hash text NOT NULL CHECK (message_hash ~ '^[a-f0-9]{64}$'),
  deployment_hash text NOT NULL CHECK (deployment_hash ~ '^[a-f0-9]{64}$'),
  program_pins jsonb NOT NULL,
  lookup_tables jsonb NOT NULL,
  last_valid_block_height sol_rewards.atomic_amount NOT NULL CHECK (last_valid_block_height > 0),
  simulation_slot sol_rewards.atomic_amount NOT NULL CHECK (simulation_slot > 0),
  simulation_hash text NOT NULL CHECK (simulation_hash ~ '^[a-f0-9]{64}$'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK ((challenge->>'challengeId')::uuid = challenge_id AND challenge->>'actorRef' = actor_ref),
  CHECK (created_at >= to_timestamp((challenge->>'issuedAt')::double precision / 1000)
     AND created_at < to_timestamp((challenge->>'expiresAt')::double precision / 1000)),
  FOREIGN KEY (cluster, source_mint, policy_hash) REFERENCES sol_rewards.coins(cluster, source_mint, policy_hash),
  UNIQUE (cluster, source_mint),
  UNIQUE (cluster, source_mint, request_id, policy_hash, intent_hash, message_hash, deployment_hash)
);
CREATE TABLE sol_rewards.launch_lock_proofs (
  proof_id uuid PRIMARY KEY,
  cluster text NOT NULL CHECK (cluster = 'mainnet-beta'),
  source_mint text NOT NULL,
  request_id uuid NOT NULL,
  policy_hash text NOT NULL,
  intent_hash text NOT NULL,
  message_hash text NOT NULL,
  deployment_hash text NOT NULL,
  signature text NOT NULL,
  finalized_slot sol_rewards.atomic_amount NOT NULL CHECK (finalized_slot > 0),
  observed_slot sol_rewards.atomic_amount NOT NULL CHECK (observed_slot >= finalized_slot),
  sharing_config text NOT NULL,
  state_hash text NOT NULL CHECK (state_hash ~ '^[a-f0-9]{64}$'),
  evidence_hash text NOT NULL CHECK (evidence_hash ~ '^[a-f0-9]{64}$'),
  graduated boolean NOT NULL,
  sdk_version text NOT NULL CHECK (sdk_version = '4.1.0'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (cluster, source_mint), UNIQUE (cluster, signature),
  FOREIGN KEY (cluster, source_mint, request_id, policy_hash, intent_hash, message_hash, deployment_hash)
    REFERENCES sol_rewards.launch_approvals(cluster, source_mint, request_id, policy_hash, intent_hash, message_hash, deployment_hash)
);
CREATE TRIGGER immutable_history BEFORE UPDATE OR DELETE OR TRUNCATE ON sol_rewards.launch_approvals
  FOR EACH STATEMENT EXECUTE FUNCTION sol_rewards.reject_history_change();
CREATE TRIGGER immutable_history BEFORE UPDATE OR DELETE OR TRUNCATE ON sol_rewards.launch_lock_proofs
  FOR EACH STATEMENT EXECUTE FUNCTION sol_rewards.reject_history_change();

DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM sol_rewards.coin_state WHERE lock_verified) THEN
    RAISE EXCEPTION 'EXISTING_UNPROVEN_LOCK_STATE';
  END IF;
END; $$;

-- Even a verifier cannot set the readiness flag without a matching persisted proof.
CREATE FUNCTION sol_rewards.require_lock_proof() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.lock_verified AND NOT EXISTS (
    SELECT 1 FROM sol_rewards.launch_lock_proofs p WHERE p.cluster=NEW.cluster AND p.source_mint=NEW.source_mint
  ) THEN RAISE EXCEPTION 'REWARD_LOCK_PROOF_REQUIRED' USING ERRCODE = '23514'; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER lock_proof_required BEFORE INSERT OR UPDATE OF lock_verified ON sol_rewards.coin_state
  FOR EACH ROW EXECUTE FUNCTION sol_rewards.require_lock_proof();
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA sol_rewards FROM PUBLIC;
REVOKE ALL ON sol_rewards.launch_approvals, sol_rewards.launch_lock_proofs FROM PUBLIC;
CREATE VIEW sol_rewards.public_launch_locks AS
SELECT cluster,source_mint,policy_hash,signature,finalized_slot::text,observed_slot::text,
       sharing_config,state_hash,evidence_hash,graduated,sdk_version
FROM sol_rewards.launch_lock_proofs;
