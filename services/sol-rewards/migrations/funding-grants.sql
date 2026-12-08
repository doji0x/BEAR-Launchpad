-- Same verified-history service, still no custody or execution permissions.
GRANT SELECT,INSERT ON sol_rewards.funding_assessments,sol_rewards.funding_certificates,
  sol_rewards.qualified_coin_state,sol_rewards.qualified_ledger_entries TO sol_rewards_receipt_indexer;
GRANT UPDATE(worker_qualified,rounding_dust) ON sol_rewards.qualified_coin_state TO sol_rewards_receipt_indexer;
GRANT SELECT ON sol_rewards.public_funding TO sol_rewards_reader;
