-- Four separate NOLOGIN group roles, assigned to distinct service identities.
-- No role below gets mint secret material, history mutation or lock-proof INSERT.
GRANT USAGE ON SCHEMA sol_rewards TO sol_rewards_inventory,sol_rewards_reserver,sol_rewards_mint_signer,sol_rewards_launch_sender;
GRANT SELECT,INSERT ON sol_rewards.mint_inventory TO sol_rewards_inventory;
GRANT SELECT,INSERT ON sol_rewards.mint_lifecycle TO sol_rewards_inventory;

GRANT SELECT (source_mint,created_at) ON sol_rewards.mint_inventory TO sol_rewards_reserver;
GRANT SELECT ON sol_rewards.policies,sol_rewards.coins,sol_rewards.coin_state,
  sol_rewards.mint_reservations,sol_rewards.mint_lifecycle,sol_rewards.launch_approvals TO sol_rewards_reserver;
GRANT INSERT ON sol_rewards.policies,sol_rewards.coins,sol_rewards.coin_state,sol_rewards.mint_reservations TO sol_rewards_reserver;
GRANT UPDATE (phase,updated_at) ON sol_rewards.mint_lifecycle TO sol_rewards_reserver;
GRANT SELECT (source_mint) ON sol_rewards.mint_signing_intents TO sol_rewards_reserver;
GRANT SELECT ON sol_rewards.mint_reservations TO sol_rewards_launch_verifier;

GRANT SELECT ON sol_rewards.mint_inventory,sol_rewards.mint_reservations,sol_rewards.mint_lifecycle,
  sol_rewards.policies,sol_rewards.launch_approvals,sol_rewards.mint_signing_intents,
  sol_rewards.launch_signed_transactions,sol_rewards.launch_submission_state TO sol_rewards_mint_signer;
GRANT INSERT ON sol_rewards.mint_signing_intents,sol_rewards.launch_signed_transactions,sol_rewards.launch_submission_state TO sol_rewards_mint_signer;
GRANT UPDATE (phase,updated_at) ON sol_rewards.mint_lifecycle TO sol_rewards_mint_signer;

GRANT SELECT ON sol_rewards.launch_signed_transactions,sol_rewards.launch_submission_state,
  sol_rewards.launch_approvals,sol_rewards.policies,sol_rewards.mint_lifecycle,
  sol_rewards.launch_lock_proofs,sol_rewards.launch_observations TO sol_rewards_launch_sender;
GRANT INSERT ON sol_rewards.launch_observations TO sol_rewards_launch_sender;
GRANT UPDATE ON sol_rewards.launch_submission_state TO sol_rewards_launch_sender;
GRANT UPDATE (phase,updated_at) ON sol_rewards.mint_lifecycle TO sol_rewards_launch_sender;

GRANT SELECT,INSERT ON sol_rewards.audit_heads,sol_rewards.audit_events,sol_rewards.outbox_messages,sol_rewards.outbox_delivery
  TO sol_rewards_inventory,sol_rewards_reserver,sol_rewards_mint_signer,sol_rewards_launch_sender;
GRANT UPDATE (sequence,event_hash) ON sol_rewards.audit_heads
  TO sol_rewards_inventory,sol_rewards_reserver,sol_rewards_mint_signer,sol_rewards_launch_sender;
-- Public reader and receipt writer deliberately receive no custody grants.
