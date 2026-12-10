-- Separate NOLOGIN groups provisioned by the migration owner. Custody credentials
-- belong only to the signer process; delivery receives persisted bytes, not keys.
GRANT USAGE ON SCHEMA sol_rewards TO sol_rewards_worker_builder,sol_rewards_worker_signer,sol_rewards_worker_delivery;
GRANT SELECT ON sol_rewards.reward_sources,sol_rewards.cash_reservations,sol_rewards.cash_reservation_state,
  sol_rewards.worker_approvals,sol_rewards.worker_attempt_state,sol_rewards.audit_heads
  TO sol_rewards_worker_builder,sol_rewards_worker_signer,sol_rewards_worker_delivery;
GRANT INSERT ON sol_rewards.audit_heads,sol_rewards.audit_events,sol_rewards.outbox_messages,sol_rewards.outbox_delivery
  TO sol_rewards_worker_builder,sol_rewards_worker_signer,sol_rewards_worker_delivery;
GRANT UPDATE(sequence,event_hash) ON sol_rewards.audit_heads TO sol_rewards_worker_builder,sol_rewards_worker_signer,sol_rewards_worker_delivery;
GRANT SELECT,UPDATE(revision) ON sol_rewards.cash_cursors TO sol_rewards_worker_builder,sol_rewards_worker_signer;
GRANT UPDATE(status) ON sol_rewards.cash_reservation_state TO sol_rewards_worker_builder;
GRANT INSERT ON sol_rewards.worker_approvals,sol_rewards.worker_attempt_state TO sol_rewards_worker_builder;
GRANT SELECT,INSERT ON sol_rewards.worker_signing_intents,sol_rewards.worker_signed_transactions TO sol_rewards_worker_signer;
GRANT UPDATE(outcome) ON sol_rewards.worker_attempt_state TO sol_rewards_worker_signer;
GRANT SELECT ON sol_rewards.worker_signed_transactions TO sol_rewards_worker_delivery;
GRANT UPDATE ON sol_rewards.worker_attempt_state TO sol_rewards_worker_delivery;
GRANT SELECT ON sol_rewards.worker_approvals,sol_rewards.worker_signing_intents,sol_rewards.worker_signed_transactions,
  sol_rewards.worker_attempt_state,sol_rewards.worker_settlements TO sol_rewards_cash_reconciler;
GRANT INSERT ON sol_rewards.worker_settlements TO sol_rewards_cash_reconciler;
GRANT UPDATE(outcome,lease_owner,lease_until) ON sol_rewards.worker_attempt_state TO sol_rewards_cash_reconciler;
GRANT UPDATE(status) ON sol_rewards.cash_reservation_state TO sol_rewards_cash_reconciler;
GRANT SELECT ON sol_rewards.worker_settlements TO sol_rewards_cash_reserver;
GRANT SELECT ON sol_rewards.public_worker_settlements TO sol_rewards_reader;
-- Trigger checks execute with the caller's privileges.
GRANT SELECT ON sol_rewards.worker_settlements TO sol_rewards_worker_delivery,sol_rewards_worker_signer,sol_rewards_worker_builder;
GRANT SELECT ON sol_rewards.cash_workers,sol_rewards.cash_cursors TO sol_rewards_worker_signer,sol_rewards_worker_delivery;
