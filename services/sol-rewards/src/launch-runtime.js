import { address,atomic,exactKeys,requireValue,uuid } from '../../../base44/shared/solRewards/primitives.js';
import { validatePolicy } from '../../../base44/shared/solRewards/policy.js';
import { privateToken,privateUrl } from './private-http.js';
import { databaseOptions,launchRoles } from './runtime-config.js';
import { createLaunchRegistry } from './launch-registry.js';
import { createMintReservations } from './mint-inventory.js';
import { createLaunchDelivery } from './launch-delivery.js';
import { createLaunchQuote } from './launch-quote.js';
import { createLaunchGateway,createLaunchGatewayServer } from './launch-gateway.js';
import { createMintSignerClient } from './mint-signer-http.js';
import { programPinKeys } from './program-pins.js';

export async function loadLaunchRuntimeConfig(input,env = process.env) {
  const common = ['mode','port','rpcUrlEnv','apiTokenEnv','databaseEnv'];
  requireValue(input && ['gateway','mint-signer','inventory'].includes(input.mode),'LAUNCH_CONFIG_REQUIRED');
  const custody = input.mode !== 'gateway';
  exactKeys(input,[...common,...(custody ? ['vaultDirectory','vaultKeyId','allowSigning'] : ['deploymentId','policyTemplate','programPins','lookupAddresses','computeUnits','priorityMicroLamports','allowCreation','allowSigning','allowBroadcast','signerUrl','signerTokenEnv'])]);
  requireValue(!env.WORKER_WALLET && env.NODE_TLS_REJECT_UNAUTHORIZED !== '0','RUNTIME_KEY_ISOLATION_REQUIRED');
  requireValue(custody || !env.SOL_REWARDS_MINT_VAULT_KEY,'RUNTIME_KEY_ISOLATION_REQUIRED');
  const value = name => { requireValue(typeof name === 'string' && /^SOL_REWARDS_[A-Z0-9_]+$/.test(name) && typeof env[name] === 'string' && env[name].length > 0,'RUNTIME_ENV_REQUIRED'); return env[name]; };
  const rpcUrl = value(input.rpcUrlEnv),rpc = new URL(rpcUrl);
  requireValue(rpc.protocol === 'https:' && !rpc.username && !rpc.password && !rpc.hash,'LAUNCH_CONFIG_REQUIRED');
  requireValue(Number.isInteger(input.port) && input.port > 0 && input.port <= 65535 && typeof input.allowSigning === 'boolean','LAUNCH_CONFIG_REQUIRED');
  const roles = input.mode === 'gateway' ? ['reserver','launch_verifier','launch_sender'] : [input.mode === 'inventory' ? 'inventory' : 'mint_signer'];
  exactKeys(input.databaseEnv,roles);
  requireValue(new Set(Object.values(input.databaseEnv)).size === roles.length,'LAUNCH_CONFIG_REQUIRED');
  const databases = Object.fromEntries(roles.map(role => [role,databaseOptions(value(input.databaseEnv[role]),role)]));
  const result = { ...structuredClone(input),rpcUrl,apiToken: privateToken(value(input.apiTokenEnv)),databases };
  if (custody) {
    requireValue(typeof input.vaultDirectory === 'string' && input.vaultDirectory.startsWith('/') && typeof input.vaultKeyId === 'string','LAUNCH_CONFIG_REQUIRED');
    result.encodedKey = input.allowSigning || input.mode === 'inventory' ? value('SOL_REWARDS_MINT_VAULT_KEY') : null;
    return result;
  }
  uuid(input.deploymentId);
  const template = await validatePolicy(input.policyTemplate);
  requireValue(template.missing.length === 1 && template.missing[0] === 'officialMint','BOOTSTRAP_TEMPLATE_REQUIRED');
  programPinKeys(input.programPins);
  requireValue(Array.isArray(input.lookupAddresses) && input.lookupAddresses.length > 0 && input.lookupAddresses.length <= 4 && new Set(input.lookupAddresses).size === input.lookupAddresses.length,'LAUNCH_LOOKUP_TABLE_REQUIRED');
  input.lookupAddresses.forEach(address);
  requireValue(Number.isInteger(input.computeUnits) && input.computeUnits >= 200000 && input.computeUnits <= 1400000,'LAUNCH_CONFIG_REQUIRED');
  atomic(input.priorityMicroLamports);
  requireValue((BigInt(input.computeUnits)*BigInt(input.priorityMicroLamports)+999999n)/1000000n <= BigInt(input.policyTemplate.maximumPriorityFeeLamports),'PRIORITY_FEE_EXCEEDED');
  requireValue(typeof input.allowCreation === 'boolean' && typeof input.allowBroadcast === 'boolean','LAUNCH_CONFIG_REQUIRED');
  result.signerUrl = privateUrl(input.signerUrl); result.signerToken = privateToken(value(input.signerTokenEnv));
  requireValue(result.signerToken !== result.apiToken,'LAUNCH_CONFIG_REQUIRED');
  return result;
}

export async function assertLaunchRuntimeRole(pool,role) {
  requireValue(launchRoles.includes(role),'RUNTIME_DATABASE_ROLE_UNSAFE');
  const { rows: [row] } = await pool.query(`SELECT current_user AS effective,r.rolsuper,r.rolcreaterole,r.rolcreatedb,r.rolreplication,r.rolbypassrls,
    EXISTS(SELECT 1 FROM pg_database WHERE datname=current_database() AND pg_has_role(session_user,datdba,'MEMBER')) AS owner,
    EXISTS(SELECT 1 FROM pg_namespace WHERE nspname='sol_rewards' AND pg_has_role(session_user,nspowner,'MEMBER')) AS schema_owner,
    EXISTS(SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='sol_rewards' AND pg_has_role(session_user,c.relowner,'MEMBER')) AS relation_owner,
    EXISTS(SELECT 1 FROM pg_roles p WHERE p.rolname LIKE 'sol_rewards_%' AND p.rolname<>$1 AND pg_has_role(session_user,p.oid,'MEMBER')) AS other_role
    FROM pg_roles r WHERE r.rolname=session_user`,[`sol_rewards_${role}`]);
  requireValue(row && row.effective === `sol_rewards_${role}` && !row.rolsuper && !row.rolcreaterole && !row.rolcreatedb && !row.rolreplication && !row.rolbypassrls && !row.owner && !row.schema_owner && !row.relation_owner && !row.other_role,'RUNTIME_DATABASE_ROLE_UNSAFE');
}

export function createLaunchRuntime({ config,pools,connection,log }) {
  const registry = createLaunchRegistry({ pool: pools.launch_verifier,connection,programPins: config.programPins,lookupAddresses: config.lookupAddresses });
  const reservations = createMintReservations({ pool: pools.reserver,registry });
  const delivery = createLaunchDelivery({ pool: pools.launch_sender,connection,registry,allowBroadcast: config.allowBroadcast });
  const gateway = createLaunchGateway({ ...config,pool: pools.reserver,reservations,delivery,
    signer: createMintSignerClient({ url: config.signerUrl,token: config.signerToken }),quoteFirstBuy: createLaunchQuote({ connection,programPins: config.programPins }) });
  return { http: createLaunchGatewayServer({ gateway,token: config.apiToken,log }),gateway,delivery };
}
