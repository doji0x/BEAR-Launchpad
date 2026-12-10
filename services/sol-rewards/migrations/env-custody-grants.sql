-- Apply after migration 010 and execution-grants.sql. Delivery receives complete
-- saved transactions through its existing role; it cannot read custody results.
GRANT SELECT,INSERT ON sol_rewards.worker_custody_signatures TO sol_rewards_worker_signer;
