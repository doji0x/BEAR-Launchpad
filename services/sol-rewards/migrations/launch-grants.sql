-- Provision sol_rewards_launch_verifier as a separate NOLOGIN group role.
-- Do not grant it to the reward receipt worker or the public API/database reader.
GRANT USAGE ON SCHEMA sol_rewards TO sol_rewards_launch_verifier;
GRANT SELECT ON sol_rewards.policies, sol_rewards.coins, sol_rewards.coin_state,
  sol_rewards.launch_approvals, sol_rewards.launch_lock_proofs,
  sol_rewards.audit_heads, sol_rewards.audit_events, sol_rewards.outbox_messages, sol_rewards.outbox_delivery
  TO sol_rewards_launch_verifier;
GRANT INSERT ON sol_rewards.launch_approvals, sol_rewards.launch_lock_proofs,
  sol_rewards.audit_heads, sol_rewards.audit_events, sol_rewards.outbox_messages, sol_rewards.outbox_delivery
  TO sol_rewards_launch_verifier;
GRANT UPDATE (lock_verified) ON sol_rewards.coin_state TO sol_rewards_launch_verifier;
GRANT UPDATE (sequence, event_hash) ON sol_rewards.audit_heads TO sol_rewards_launch_verifier;
GRANT SELECT ON sol_rewards.launch_lock_proofs TO sol_rewards_writer;
GRANT SELECT ON sol_rewards.public_launch_locks TO sol_rewards_reader;
