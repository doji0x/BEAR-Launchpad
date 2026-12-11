import { lstat,readFile,realpath } from 'node:fs/promises';
import { isAbsolute,join,normalize } from 'node:path';
import { createPrivateKey,X509Certificate } from 'node:crypto';
import { exactKeys,requireValue } from '../../../base44/shared/solRewards/primitives.js';
import { loadLaunchRuntimeConfig } from './launch-runtime.js';
import { loadRuntimeConfig } from './runtime-config.js';
import { hostRoles } from './host-migrations.js';
import { createEnvironmentMintWrapping } from './mint-env-vault.js';
import { workerAddressFromEnvironment } from './worker-env-key.js';
import { launchDomain } from './host-domain.js';

const requireCheck = condition => requireValue(condition,'HOST_CHECK_FAILED');
const names = ['gateway','mint-signer','inventory','worker','worker-signer'];

// Deliberately accepts the setup script's simple env format only. Compose and
// Node must see identical values: no interpolation, quoting, comments or escapes.
export function parseHostEnvironment(text) {
  requireCheck(typeof text === 'string' && text.length <= 65536);
  const result = Object.create(null);
  for (const line of text.split('\n')) {
    if (line === '') continue;
    const match = /^([A-Z][A-Z0-9_]*)=([^\r\n]*)$/.exec(line);
    requireCheck(match && !Object.hasOwn(result,match[1]));
    const [,key,value] = match;
    requireCheck(value === value.trim() && !/[$#'"\\\x00-\x1f\x7f]/.test(value));
    result[key] = value;
  }
  return result;
}

// Offline inspection of this Compose package, not proof of deployment or chain
// state. All error text and private input stays inside this boundary.
export async function inspectHostConfiguration(directory,{ domain,now = Date.now(),ownerUid = 1000 } = {}) {
  const checks = [],configs = {},environments = {},loaded = {};
  const check = async (name,operation) => {
    try { await operation(); checks.push({ name,ok: true }); return true; }
    catch { checks.push({ name,ok: false }); return false; }
  };
  const report = () => ({ event: 'host.configuration_checked',configurationReady: checks.every(row => row.ok),productionReady: false,
    activation: { creation: configs.gateway?.allowCreation === true,broadcast: configs.gateway?.allowBroadcast === true,
      launchSigning: configs.gateway?.allowSigning === true,mintSigning: configs['mint-signer']?.allowSigning === true,
      rewardExecution: configs.worker?.schedule?.executionEnabled === true,workerSigning: configs['worker-signer']?.allowSigning === true },
    checks,notChecked: ['dns_https','base44_release','database_migrations_and_roles','mainnet_programs_and_lookup_tables',
      'mint_inventory','legacy_worker_pause','wallet_history_and_cash','backup_restore','external_audit_and_alerts','live_launch_and_burn_acceptance'] });
  if (!await check('private_directory',async () => {
    // The CLI always uses the container's UID 1000. Unit fixtures may run under
    // a different unprivileged CI user without chown privileges.
    requireCheck(Number.isInteger(ownerUid) && ownerUid >= 0 && typeof directory === 'string' && isAbsolute(directory) && normalize(directory) === directory && await realpath(directory) === directory);
    for (const name of ['','config','tls','mint-vault']) {
      const item = await lstat(join(directory,name));
      requireCheck(item.isDirectory() && !item.isSymbolicLink() && item.uid === ownerUid && (item.mode & 0o777) === 0o700);
    }
  })) return report();
  const read = async (name,{ publicFile = false } = {}) => {
    const path = join(directory,name),item = await lstat(path);
    requireCheck(item.isFile() && !item.isSymbolicLink() && item.uid === ownerUid && item.size <= 65536 &&
      (publicFile ? [0o600,0o644].includes(item.mode & 0o777) : (item.mode & 0o777) === 0o600));
    return readFile(path,'utf8');
  };
  for (const name of names) await check(`${name}_configuration`,async () => {
    const config = JSON.parse(await read(`config/${name}.json`)),env = parseHostEnvironment(await read(`${name}.env`));
    configs[name] = config; environments[name] = env;
    const allowed = [config.rpcUrlEnv,config.apiTokenEnv,...Object.values(config.databaseEnv),
      ...(config.signerTokenEnv ? [config.signerTokenEnv] : []),
      ...(['mint-signer','inventory'].includes(name) ? ['SOL_REWARDS_MINT_VAULT_KEY'] : []),
      ...(name === 'worker-signer' ? ['WORKER_WALLET'] : [])];
    requireCheck(new Set(allowed).size === allowed.length); exactKeys(env,allowed);
    const mode = { gateway: 'gateway','mint-signer': 'mint-signer',inventory: 'inventory',worker: 'worker','worker-signer': 'signer' }[name];
    requireCheck(config.mode === mode);
    loaded[name] = ['worker','worker-signer'].includes(name) ? loadRuntimeConfig(config,env) : await loadLaunchRuntimeConfig(config,env);
  });
  await check('domain_and_base44_bridge',async () => {
    launchDomain(domain); requireCheck(!/\.(invalid|localhost|local|test|example)$/.test(domain));
    const proxy = parseHostEnvironment(await read('proxy.env')),bridge = parseHostEnvironment(await read('base44-launch-secrets.env'));
    exactKeys(proxy,['BULLPAD_LAUNCH_DOMAIN']); exactKeys(bridge,['SOL_REWARDS_LAUNCH_URL','SOL_REWARDS_LAUNCH_TOKEN']);
    requireCheck(proxy.BULLPAD_LAUNCH_DOMAIN === domain && bridge.SOL_REWARDS_LAUNCH_URL === `https://${domain}` &&
      bridge.SOL_REWARDS_LAUNCH_TOKEN === loaded.gateway.apiToken);
  });
  await check('private_service_links',() => {
    requireCheck(loaded.gateway.port === 8780 && loaded['mint-signer'].port === 8781 && loaded.worker.port === 8788 && loaded['worker-signer'].port === 8787 &&
      loaded.gateway.signerUrl === 'http://127.0.0.1:8781' && loaded.worker.signerUrl === 'http://127.0.0.1:8787' &&
      loaded.gateway.signerToken === loaded['mint-signer'].apiToken && loaded.worker.signerToken === loaded['worker-signer'].apiToken &&
      loaded.inventory.apiToken === loaded['mint-signer'].apiToken);
    requireCheck(new Set([loaded.gateway.apiToken,loaded['mint-signer'].apiToken,loaded.worker.apiToken,loaded['worker-signer'].apiToken]).size === 4);
  });
  await check('worker_key_and_policy',() => {
    const address = workerAddressFromEnvironment(environments['worker-signer']);
    requireCheck(address === loaded.gateway.policyTemplate.workerAddress && address === loaded.worker.workerAddress && address === loaded['worker-signer'].workerAddress);
    requireCheck(loaded.worker.lookupAddresses.length > 0 && BigInt(loaded.worker.schedule.maximumPurchaseLamports) <= BigInt(loaded.gateway.policyTemplate.maximumCycleSpendLamports));
  });
  await check('mint_wrapping',() => {
    const mint = loaded['mint-signer'],inventory = loaded.inventory,key = environments['mint-signer'].SOL_REWARDS_MINT_VAULT_KEY;
    requireCheck(mint.vaultDirectory === '/mint-vault' && inventory.vaultDirectory === '/mint-vault' && mint.vaultKeyId === inventory.vaultKeyId && key === environments.inventory.SOL_REWARDS_MINT_VAULT_KEY);
    createEnvironmentMintWrapping({ encodedKey: key,keyId: mint.vaultKeyId }).destroy();
  });
  await check('database_credentials_and_tls_policy',async () => {
    const roles = JSON.parse(await read('roles.json')); exactKeys(roles,hostRoles);
    requireCheck(Object.values(roles).every(value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)) && new Set(Object.values(roles)).size === hostRoles.length);
    for (const name of names) for (const [role,db] of Object.entries(loaded[name].databases)) {
      requireCheck(db.host === 'database' && db.port === 5432 && db.database === 'bullpad' && db.user === `burn_login_${role}` &&
        db.password === roles[role] && db.ssl?.rejectUnauthorized === true && db.options === `-c role=sol_rewards_${role}`);
    }
    const migration = parseHostEnvironment(await read('migration.env')),password = (await read('postgres-password')).trim();
    exactKeys(migration,['SOL_REWARDS_MIGRATION_DATABASE_URL']);
    requireCheck(/^[a-f0-9]{64}$/.test(password) && !Object.values(roles).includes(password) &&
      migration.SOL_REWARDS_MIGRATION_DATABASE_URL === `postgresql://postgres:${password}@database:5432/bullpad`);
  });
  await check('database_certificate',async () => {
    const cert = new X509Certificate(await read('tls/server.crt',{ publicFile: true })),ca = new X509Certificate(await read('tls/ca.crt',{ publicFile: true }));
    requireCheck(Number.isFinite(now) && cert.validFromDate.getTime() <= now && cert.validToDate.getTime() > now + 30*86400000 &&
      cert.ca && cert.checkHost('database',{ subject: 'never' }) === 'database' && cert.raw.equals(ca.raw) && cert.verify(cert.publicKey) &&
      cert.checkPrivateKey(createPrivateKey(await read('tls/server.key'))));
  });
  return report();
}
