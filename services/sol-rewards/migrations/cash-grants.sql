-- Separate NOLOGIN groups, provisioned by migration owner. Neither is a signer.
GRANT USAGE ON SCHEMA sol_rewards TO sol_rewards_cash_reconciler,sol_rewards_cash_reserver;
GRANT SELECT ON sol_rewards.reward_sources,sol_rewards.receipts,sol_rewards.distribution_proofs,
  sol_rewards.funding_certificates,sol_rewards.qualified_ledger_entries,sol_rewards.audit_heads,
  sol_rewards.cash_workers,sol_rewards.cash_cursors,sol_rewards.cash_transactions,
  sol_rewards.cash_receipt_bindings,sol_rewards.cash_operating_seeds,sol_rewards.cash_reservations,
  sol_rewards.cash_reservation_state TO sol_rewards_cash_reconciler,sol_rewards_cash_reserver;
GRANT INSERT ON sol_rewards.audit_heads,sol_rewards.audit_events,sol_rewards.outbox_messages,sol_rewards.outbox_delivery
  TO sol_rewards_cash_reconciler,sol_rewards_cash_reserver;
GRANT UPDATE(sequence,event_hash) ON sol_rewards.audit_heads TO sol_rewards_cash_reconciler,sol_rewards_cash_reserver;
GRANT SELECT,INSERT ON sol_rewards.cash_history_items TO sol_rewards_cash_reconciler;
GRANT INSERT ON sol_rewards.cash_workers,sol_rewards.cash_cursors,sol_rewards.cash_transactions,
  sol_rewards.cash_receipt_bindings,sol_rewards.cash_operating_seeds TO sol_rewards_cash_reconciler;
GRANT UPDATE ON sol_rewards.cash_cursors TO sol_rewards_cash_reconciler;
-- Row locking requires UPDATE privilege; append-only triggers still reject any
-- attempted history mutation. The reserver locks only the mutable cursor row.
GRANT UPDATE(credit_lamports) ON sol_rewards.cash_transactions TO sol_rewards_cash_reconciler;
GRANT UPDATE(revision) ON sol_rewards.cash_cursors TO sol_rewards_cash_reserver;
GRANT INSERT ON sol_rewards.cash_reservations,sol_rewards.cash_reservation_state TO sol_rewards_cash_reserver;
GRANT UPDATE(status) ON sol_rewards.cash_reservation_state TO sol_rewards_cash_reserver;
GRANT SELECT ON sol_rewards.public_cash_reservations TO sol_rewards_reader;
