-- Append-only deployment/official-mint bindings. Runtime roles never replace a
-- signed bootstrap. A retired, never-signed mint remains permanently retired.
CREATE TABLE sol_rewards.launch_deployments (
  deployment_id uuid PRIMARY KEY,
  template_hash text NOT NULL CHECK(template_hash ~ '^[a-f0-9]{64}$'),
  template jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE sol_rewards.official_launch_bindings (
  deployment_id uuid NOT NULL REFERENCES sol_rewards.launch_deployments,
  request_id uuid PRIMARY KEY REFERENCES sol_rewards.mint_reservations,
  source_mint text UNIQUE NOT NULL REFERENCES sol_rewards.mint_inventory,
  policy_hash text NOT NULL REFERENCES sol_rewards.policies,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE sol_rewards.launch_challenges (
  request_id uuid PRIMARY KEY REFERENCES sol_rewards.mint_reservations,
  challenge_id uuid UNIQUE NOT NULL,
  intent_hash text NOT NULL CHECK(intent_hash ~ '^[a-f0-9]{64}$'),
  intent jsonb NOT NULL,
  challenge jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE FUNCTION sol_rewards.guard_official_binding() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- Also protects direct/concurrent SQL callers using the reservation role.
  PERFORM pg_advisory_xact_lock(hashtextextended('launch-deployment:' || NEW.deployment_id::text,0));
  IF EXISTS(SELECT 1 FROM sol_rewards.official_launch_bindings b
    JOIN sol_rewards.mint_lifecycle s USING(source_mint)
    WHERE b.deployment_id=NEW.deployment_id AND s.phase<>'retired') THEN
    RAISE EXCEPTION 'OFFICIAL_LAUNCH_IN_PROGRESS';
  END IF;
  IF NOT EXISTS(SELECT 1 FROM sol_rewards.mint_reservations r
    JOIN sol_rewards.policies p USING(policy_hash) JOIN sol_rewards.mint_lifecycle s USING(source_mint)
    JOIN sol_rewards.launch_deployments d ON d.deployment_id=NEW.deployment_id
    WHERE r.request_id=NEW.request_id AND r.source_mint=NEW.source_mint AND r.policy_hash=NEW.policy_hash
      AND s.phase='reserved' AND p.manifest->>'officialMint'=NEW.source_mint
      AND (p.manifest-'officialMint')=(d.template-'officialMint')) THEN
    RAISE EXCEPTION 'INVALID_OFFICIAL_BINDING';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER official_binding_guard BEFORE INSERT ON sol_rewards.official_launch_bindings
  FOR EACH ROW EXECUTE FUNCTION sol_rewards.guard_official_binding();
DO $$ DECLARE relation text; BEGIN
  FOREACH relation IN ARRAY ARRAY['launch_deployments','official_launch_bindings','launch_challenges'] LOOP
    EXECUTE format('CREATE TRIGGER immutable_history BEFORE UPDATE OR DELETE OR TRUNCATE ON sol_rewards.%I FOR EACH STATEMENT EXECUTE FUNCTION sol_rewards.reject_history_change()',relation);
  END LOOP;
END; $$;
REVOKE ALL ON sol_rewards.launch_deployments,sol_rewards.official_launch_bindings,sol_rewards.launch_challenges FROM PUBLIC;
REVOKE ALL ON FUNCTION sol_rewards.guard_official_binding() FROM PUBLIC;
