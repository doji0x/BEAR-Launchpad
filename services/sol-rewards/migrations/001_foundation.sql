-- Apply once with a migration owner, never with the worker role.
-- This migration has no live-chain connection and no signing capability.
CREATE SCHEMA sol_rewards;
REVOKE ALL ON SCHEMA sol_rewards FROM PUBLIC;
CREATE DOMAIN sol_rewards.atomic_amount AS numeric
  CHECK (VALUE >= 0 AND VALUE = trunc(VALUE) AND VALUE < power(10::numeric, 78));

CREATE TABLE sol_rewards.policies (
  policy_hash text PRIMARY KEY CHECK (policy_hash ~ '^[a-f0-9]{64}$'),
  manifest jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE sol_rewards.coins (
  cluster text NOT NULL CHECK (cluster = 'mainnet-beta'),
  source_mint text NOT NULL,
  policy_hash text NOT NULL REFERENCES sol_rewards.policies(policy_hash),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (cluster, source_mint),
  UNIQUE (cluster, source_mint, policy_hash)
);
CREATE TABLE sol_rewards.coin_state (
  cluster text NOT NULL,
  source_mint text NOT NULL,
  worker_received sol_rewards.atomic_amount NOT NULL DEFAULT 0,
  rounding_dust smallint NOT NULL DEFAULT 0 CHECK (rounding_dust BETWEEN 0 AND 2),
  lock_verified boolean NOT NULL DEFAULT false,
  PRIMARY KEY (cluster, source_mint),
  FOREIGN KEY (cluster, source_mint) REFERENCES sol_rewards.coins(cluster, source_mint)
);
CREATE TABLE sol_rewards.receipts (
  receipt_id uuid PRIMARY KEY,
  cluster text NOT NULL,
  source_mint text NOT NULL,
  policy_hash text NOT NULL,
  signature text NOT NULL,
  instruction_path text NOT NULL CHECK (instruction_path ~ '^(0|[1-9][0-9]{0,4})(/(0|[1-9][0-9]{0,4})){0,7}$'),
  recipient text NOT NULL,
  amount_lamports sol_rewards.atomic_amount NOT NULL CHECK (amount_lamports > 0 AND amount_lamports <= 18446744073709551615),
  finalized_slot sol_rewards.atomic_amount NOT NULL,
  evidence_hash text NOT NULL CHECK (evidence_hash ~ '^[a-f0-9]{64}$'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (cluster, source_mint, policy_hash) REFERENCES sol_rewards.coins(cluster, source_mint, policy_hash),
  UNIQUE (cluster, signature, instruction_path, source_mint, recipient)
);
CREATE TABLE sol_rewards.ledger_entries (
  entry_id uuid PRIMARY KEY,
  receipt_id uuid NOT NULL REFERENCES sol_rewards.receipts(receipt_id),
  purpose text NOT NULL CHECK (purpose IN ('official', 'child', 'operations')),
  amount_lamports sol_rewards.atomic_amount NOT NULL CHECK (amount_lamports > 0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (receipt_id, purpose)
);
CREATE TABLE sol_rewards.audit_heads (
  aggregate_id text PRIMARY KEY,
  sequence bigint NOT NULL DEFAULT 0 CHECK (sequence >= 0),
  event_hash text NOT NULL DEFAULT repeat('0', 64) CHECK (event_hash ~ '^[a-f0-9]{64}$')
);
CREATE TABLE sol_rewards.audit_events (
  event_id uuid PRIMARY KEY,
  aggregate_id text NOT NULL REFERENCES sol_rewards.audit_heads(aggregate_id),
  sequence bigint NOT NULL CHECK (sequence > 0),
  event_hash text NOT NULL CHECK (event_hash ~ '^[a-f0-9]{64}$'),
  envelope jsonb NOT NULL,
  persisted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (aggregate_id, sequence)
);
-- Content is immutable. Delivery state is kept separately so retries cannot alter evidence.
CREATE TABLE sol_rewards.outbox_messages (
  message_id uuid PRIMARY KEY,
  event_id uuid NOT NULL REFERENCES sol_rewards.audit_events(event_id),
  topic text NOT NULL CHECK (topic IN ('audit.export', 'receipt.recorded')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (event_id, topic)
);
CREATE TABLE sol_rewards.outbox_delivery (
  message_id uuid PRIMARY KEY REFERENCES sol_rewards.outbox_messages(message_id),
  available_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  lease_owner uuid,
  lease_epoch bigint NOT NULL DEFAULT 0 CHECK (lease_epoch >= 0),
  lease_until timestamptz,
  delivered_at timestamptz,
  CHECK ((lease_owner IS NULL) = (lease_until IS NULL))
);
CREATE INDEX outbox_pending ON sol_rewards.outbox_delivery (available_at, message_id) WHERE delivered_at IS NULL;
CREATE INDEX coin_receipts ON sol_rewards.receipts (cluster, source_mint, finalized_slot);

CREATE FUNCTION sol_rewards.reject_history_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'SOL_REWARDS_HISTORY_IS_APPEND_ONLY' USING ERRCODE = '55000';
END;
$$;
DO $$
DECLARE relation text;
BEGIN
  FOREACH relation IN ARRAY ARRAY['policies','coins','receipts','ledger_entries','audit_events','outbox_messages'] LOOP
    EXECUTE format('CREATE TRIGGER immutable_history BEFORE UPDATE OR DELETE OR TRUNCATE ON sol_rewards.%I FOR EACH STATEMENT EXECUTE FUNCTION sol_rewards.reject_history_change()', relation);
  END LOOP;
END;
$$;
REVOKE ALL ON ALL TABLES IN SCHEMA sol_rewards FROM PUBLIC;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA sol_rewards FROM PUBLIC;

-- Narrow, finalized evidence projection; no actor, private evidence or outbox fields.
CREATE VIEW sol_rewards.public_receipts AS
SELECT r.cluster, r.source_mint, r.signature, r.instruction_path, r.recipient,
       r.amount_lamports::text, r.finalized_slot::text, r.policy_hash,
       COALESCE(sum(l.amount_lamports) FILTER (WHERE l.purpose = 'official'), 0)::text AS official_lamports,
       COALESCE(sum(l.amount_lamports) FILTER (WHERE l.purpose = 'child'), 0)::text AS child_lamports,
       COALESCE(sum(l.amount_lamports) FILTER (WHERE l.purpose = 'operations'), 0)::text AS operations_lamports
FROM sol_rewards.receipts r LEFT JOIN sol_rewards.ledger_entries l USING (receipt_id)
GROUP BY r.receipt_id;
