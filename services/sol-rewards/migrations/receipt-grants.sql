-- Provision the sol_rewards_receipt_indexer NOLOGIN group separately. Use a
-- separate service identity. It receives no custody or launch-verifier role.
GRANT USAGE ON SCHEMA sol_rewards TO sol_rewards_receipt_indexer;
GRANT SELECT ON sol_rewards.reward_sources, sol_rewards.policies, sol_rewards.coins,
  sol_rewards.coin_state, sol_rewards.receipts, sol_rewards.ledger_entries,
  sol_rewards.distribution_proofs, sol_rewards.reward_cursors, sol_rewards.reward_history_items,
  sol_rewards.reward_history_results, sol_rewards.audit_heads TO sol_rewards_receipt_indexer;
GRANT INSERT ON sol_rewards.receipts, sol_rewards.ledger_entries,
  sol_rewards.distribution_proofs, sol_rewards.reward_cursors, sol_rewards.reward_history_items,
  sol_rewards.reward_history_results, sol_rewards.audit_heads, sol_rewards.audit_events,
  sol_rewards.outbox_messages, sol_rewards.outbox_delivery TO sol_rewards_receipt_indexer;
GRANT UPDATE ON sol_rewards.reward_cursors TO sol_rewards_receipt_indexer;
GRANT UPDATE (worker_received,rounding_dust) ON sol_rewards.coin_state TO sol_rewards_receipt_indexer;
GRANT UPDATE (sequence,event_hash) ON sol_rewards.audit_heads TO sol_rewards_receipt_indexer;
GRANT SELECT ON sol_rewards.public_distributions TO sol_rewards_reader;
