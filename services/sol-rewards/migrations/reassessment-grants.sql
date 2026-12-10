-- Provision sol_rewards_funding_reviewer NOLOGIN separately. This identity
-- cannot write receipts, history cursors, launch proofs, keys or signed bytes.
GRANT USAGE ON SCHEMA sol_rewards TO sol_rewards_funding_reviewer;
GRANT SELECT ON sol_rewards.reward_sources,sol_rewards.receipts,sol_rewards.distribution_proofs,
  sol_rewards.funding_assessments,sol_rewards.funding_certificates,sol_rewards.qualified_coin_state,
  sol_rewards.qualified_ledger_entries,sol_rewards.audit_heads,
  sol_rewards.funding_reassessment_jobs,sol_rewards.funding_reassessment_requests,
  sol_rewards.funding_reassessment_attempts TO sol_rewards_funding_reviewer;
GRANT INSERT ON sol_rewards.funding_assessments,sol_rewards.funding_certificates,
  sol_rewards.qualified_coin_state,sol_rewards.qualified_ledger_entries,
  sol_rewards.audit_heads,sol_rewards.audit_events,sol_rewards.outbox_messages,sol_rewards.outbox_delivery,
  sol_rewards.funding_reassessment_jobs,sol_rewards.funding_reassessment_requests,
  sol_rewards.funding_reassessment_attempts TO sol_rewards_funding_reviewer;
GRANT UPDATE(worker_qualified,rounding_dust) ON sol_rewards.qualified_coin_state TO sol_rewards_funding_reviewer;
GRANT UPDATE(sequence,event_hash) ON sol_rewards.audit_heads TO sol_rewards_funding_reviewer;
GRANT UPDATE(state,lease_epoch,attempt_count,lease_until,retry_after) ON sol_rewards.funding_reassessment_jobs TO sol_rewards_funding_reviewer;
GRANT SELECT,INSERT ON sol_rewards.funding_reassessment_jobs TO sol_rewards_receipt_indexer;
GRANT SELECT ON sol_rewards.public_funding_reassessment TO sol_rewards_reader;
