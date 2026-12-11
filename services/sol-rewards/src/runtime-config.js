import { address, atomic, exactKeys, MAX_U64, requireValue, RewardError } from '../../../base44/shared/solRewards/primitives.js';
import { privateToken, privateUrl } from './private-http.js';
import { validateSchedule } from './worker-scheduler.js';

export const runtimeRoles = Object.freeze(['scheduler', 'receipt_indexer', 'cash_reconciler', 'cash_reserver', 'fee_historian', 'worker_builder', 'worker_delivery']);
export const launchRoles = Object.freeze(['inventory','reserver','mint_signer','launch_verifier','launch_sender']);
const envName = name => requireValue(typeof name === 'string' && /^SOL_REWARDS_[A-Z0-9_]+$/.test(name), 'RUNTIME_CONFIG_INVALID');
const requiredEnv = (env, name) => { envName(name); requireValue(typeof env[name] === 'string' && env[name].length > 0, 'RUNTIME_ENV_REQUIRED'); return env[name]; };

export function databaseOptions(value, role) {
  try {
    const url = new URL(value);
    requireValue(['postgres:', 'postgresql:'].includes(url.protocol) && url.hostname && url.username && url.password &&
      !url.search && !url.hash && /^\/[A-Za-z0-9_-]+$/.test(url.pathname), 'RUNTIME_DATABASE_INVALID');
    requireValue([...runtimeRoles, 'worker_signer',...launchRoles].includes(role), 'RUNTIME_DATABASE_INVALID');
    const local = ['127.0.0.1', '[::1]'].includes(url.hostname);
    return { host: url.hostname.replace(/^\[|\]$/g, ''), port: Number(url.port || 5432), database: url.pathname.slice(1),
      user: decodeURIComponent(url.username), password: decodeURIComponent(url.password), ssl: local ? false : { rejectUnauthorized: true },
      options: `-c role=sol_rewards_${role}`, max: 3, connectionTimeoutMillis: 5000, query_timeout: 20000,
      statement_timeout: 15000, idle_in_transaction_session_timeout: 20000, application_name: `sol-rewards-${role}` };
  } catch { throw new RewardError('RUNTIME_DATABASE_INVALID'); }
}

export function loadRuntimeConfig(input, env = process.env) {
  requireValue(input && ['signer', 'worker'].includes(input.mode), 'RUNTIME_CONFIG_INVALID');
  const common = ['mode', 'workerAddress', 'port', 'rpcUrlEnv', 'apiTokenEnv', 'databaseEnv'];
  exactKeys(input, [...common, ...(input.mode === 'signer' ? ['allowSigning'] : ['signerUrl', 'signerTokenEnv', 'lookupAddresses', 'computeUnits', 'priorityMicroLamports', 'schedule'])]);
  address(input.workerAddress);
  requireValue(Number.isInteger(input.port) && input.port > 0 && input.port <= 65535, 'RUNTIME_CONFIG_INVALID');
  requireValue(env.NODE_TLS_REJECT_UNAUTHORIZED !== '0', 'RUNTIME_CONFIG_INVALID');
  const rpcUrl = requiredEnv(env, input.rpcUrlEnv);
  let rpc; try { rpc = new URL(rpcUrl); } catch { throw new RewardError('RUNTIME_CONFIG_INVALID'); }
  requireValue(!rpc.username && !rpc.password && !rpc.hash && (rpc.protocol === 'https:' || rpc.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(rpc.hostname)), 'RUNTIME_CONFIG_INVALID');
  const apiToken = privateToken(requiredEnv(env, input.apiTokenEnv));
  const roles = input.mode === 'signer' ? ['worker_signer'] : runtimeRoles;
  exactKeys(input.databaseEnv, roles);
  requireValue(new Set(Object.values(input.databaseEnv)).size === roles.length, 'RUNTIME_CONFIG_INVALID');
  const databases = Object.fromEntries(roles.map(role => [role, databaseOptions(requiredEnv(env, input.databaseEnv[role]), role)]));
  const result = { mode: input.mode, workerAddress: input.workerAddress, port: input.port, rpcUrl, apiToken, databases };
  if (input.mode === 'signer') {
    requireValue(typeof input.allowSigning === 'boolean', 'RUNTIME_CONFIG_INVALID');
    return { ...result, allowSigning: input.allowSigning };
  }
  // Reject accidental custody leakage into the coordinator process.
  requireValue(!env.WORKER_WALLET, 'RUNTIME_KEY_ISOLATION_REQUIRED');
  requireValue(Array.isArray(input.lookupAddresses) && input.lookupAddresses.length <= 4 && new Set(input.lookupAddresses).size === input.lookupAddresses.length, 'RUNTIME_CONFIG_INVALID');
  input.lookupAddresses.forEach(address);
  requireValue(Number.isInteger(input.computeUnits) && input.computeUnits > 0 && input.computeUnits <= 1400000, 'RUNTIME_CONFIG_INVALID');
  atomic(input.priorityMicroLamports, { max: MAX_U64 });
  const schedule = validateSchedule(input.schedule);
  requireValue(!schedule.executionEnabled || input.lookupAddresses.length > 0, 'WORKER_LOOKUP_TABLE_REQUIRED');
  const signerToken = privateToken(requiredEnv(env, input.signerTokenEnv));
  requireValue(signerToken !== apiToken, 'RUNTIME_CONFIG_INVALID');
  return { ...result, signerUrl: privateUrl(input.signerUrl), signerToken, lookupAddresses: [...input.lookupAddresses],
    computeUnits: input.computeUnits, priorityMicroLamports: input.priorityMicroLamports, schedule };
}

export async function assertRuntimeRole(pool, role) {
  // SET ROLE alone is insufficient if the login can RESET ROLE to an owner or
  // acquire signing privileges. Check the login as well as the effective role.
  const { rows: [row] } = await pool.query(`SELECT current_user AS effective,session_user AS login,r.rolsuper,r.rolcreaterole,r.rolreplication,r.rolbypassrls,
    EXISTS(SELECT 1 FROM pg_database WHERE datname=current_database() AND pg_has_role(session_user,datdba,'MEMBER')) AS database_owner,
    EXISTS(SELECT 1 FROM pg_namespace WHERE nspname='sol_rewards' AND pg_has_role(session_user,nspowner,'MEMBER')) AS schema_owner,
    pg_has_role(session_user,'sol_rewards_worker_signer','MEMBER') AS signer_member,
    EXISTS(SELECT 1 FROM pg_roles p WHERE p.rolname IN ('sol_rewards_mint_signer','sol_rewards_inventory','sol_rewards_launch_verifier')
      AND pg_has_role(session_user,p.oid,'MEMBER')) AS mint_member,
    EXISTS(SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='sol_rewards'
      AND pg_has_role(session_user,c.relowner,'MEMBER')) AS relation_owner
    FROM pg_roles r WHERE r.rolname=session_user`);
  requireValue(row && row.effective === `sol_rewards_${role}` && !row.rolsuper && !row.rolcreaterole && !row.rolreplication && !row.rolbypassrls &&
    !row.database_owner && !row.schema_owner && !row.relation_owner && !row.mint_member &&
    (role === 'worker_signer' || !row.signer_member), 'RUNTIME_DATABASE_ROLE_UNSAFE');
}
