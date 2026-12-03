-- Provision these NOLOGIN group roles separately with an infrastructure administrator.
-- Run this grants file as the migration owner. Never grant that owner's role to workers.
GRANT USAGE ON SCHEMA sol_rewards TO sol_rewards_writer, sol_rewards_reader;
GRANT SELECT ON sol_rewards.policies, sol_rewards.coins, sol_rewards.coin_state,
  sol_rewards.receipts, sol_rewards.ledger_entries, sol_rewards.audit_heads,
  sol_rewards.audit_events, sol_rewards.outbox_messages, sol_rewards.outbox_delivery TO sol_rewards_writer;
GRANT INSERT ON sol_rewards.policies, sol_rewards.coins,
  sol_rewards.receipts, sol_rewards.ledger_entries, sol_rewards.audit_heads,
  sol_rewards.audit_events, sol_rewards.outbox_messages, sol_rewards.outbox_delivery TO sol_rewards_writer;
GRANT INSERT (cluster, source_mint) ON sol_rewards.coin_state TO sol_rewards_writer;
GRANT UPDATE (worker_received, rounding_dust) ON sol_rewards.coin_state TO sol_rewards_writer;
GRANT UPDATE (sequence, event_hash) ON sol_rewards.audit_heads TO sol_rewards_writer;
GRANT UPDATE (available_at, lease_owner, lease_epoch, lease_until, delivered_at) ON sol_rewards.outbox_delivery TO sol_rewards_writer;
GRANT SELECT ON sol_rewards.public_receipts TO sol_rewards_reader;
-- No signing/outbox bytes exist in P1. Separate custody roles are required in P5.
