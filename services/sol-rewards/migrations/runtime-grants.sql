-- Provision sol_rewards_scheduler as a NOLOGIN group, with a separate login.
GRANT USAGE ON SCHEMA sol_rewards TO sol_rewards_scheduler;
GRANT SELECT ON sol_rewards.reward_sources,sol_rewards.cash_workers,sol_rewards.cash_cursors,
  sol_rewards.cash_reservations,sol_rewards.cash_reservation_state,sol_rewards.worker_attempt_state,
  sol_rewards.worker_settlements,sol_rewards.cash_verified_qualified,sol_rewards.receipts,
  sol_rewards.funding_certificates,sol_rewards.historical_funding_certificates,
  sol_rewards.cash_transactions,sol_rewards.cash_receipt_bindings,sol_rewards.historical_cash_bindings,
  sol_rewards.runtime_leases,sol_rewards.runtime_cycles,sol_rewards.runtime_cycle_state,sol_rewards.runtime_binding_checks,sol_rewards.audit_heads
  TO sol_rewards_scheduler;
GRANT SELECT(attempt_id) ON sol_rewards.worker_signing_intents TO sol_rewards_scheduler;
GRANT INSERT ON sol_rewards.runtime_leases,sol_rewards.runtime_cycles,sol_rewards.runtime_cycle_state,sol_rewards.runtime_binding_checks,
  sol_rewards.audit_heads,sol_rewards.audit_events,sol_rewards.outbox_messages,sol_rewards.outbox_delivery TO sol_rewards_scheduler;
GRANT UPDATE(lease_owner,lease_epoch,lease_until,source_cursor) ON sol_rewards.runtime_leases TO sol_rewards_scheduler;
GRANT UPDATE(status,finished_at,verification_reason,retry_class) ON sol_rewards.runtime_cycle_state TO sol_rewards_scheduler;
GRANT UPDATE(checked_at) ON sol_rewards.runtime_binding_checks TO sol_rewards_scheduler;
GRANT UPDATE(sequence,event_hash) ON sol_rewards.audit_heads TO sol_rewards_scheduler;
