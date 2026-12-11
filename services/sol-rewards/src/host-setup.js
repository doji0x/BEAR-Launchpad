import { mkdir,writeFile,readFile,chown,chmod } from 'node:fs/promises';
import { isAbsolute,join,normalize } from 'node:path';
import { randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { draftPolicy } from '../../../base44/shared/solRewards/policy.js';
import { requireValue } from '../../../base44/shared/solRewards/primitives.js';
import { hostRoles } from './host-migrations.js';
import { launchDomain } from './host-domain.js';
const execute = promisify(execFile);
const secret = () => randomBytes(32).toString('hex');

// Run on the target host. Refuses an existing directory: credentials and sealed
// inventory must never be silently rotated by a second setup command.
export async function prepareHost(directory,{ domain = 'launch.example.invalid' } = {}) {
  requireValue(isAbsolute(directory) && normalize(directory) === directory,'HOST_DIRECTORY_REQUIRED');
  launchDomain(domain);
  await mkdir(directory,{ mode: 0o700 });
  const paths = [directory];
  async function folder(name) { const path = join(directory,name); await mkdir(path,{ mode: 0o700 }); paths.push(path); }
  async function write(name,value,mode = 0o600) { const path = join(directory,name); await writeFile(path,value,{ flag: 'wx',mode }); paths.push(path); }
  const json = (name,value) => write(name,JSON.stringify(value,null,2)+'\n');
  const envFile = (name,values) => write(name,Object.entries(values).map(([key,value]) => `${key}=${value}`).join('\n')+'\n');
  for (const name of ['config','tls','mint-vault']) await folder(name);
  const credentials = Object.fromEntries(hostRoles.map(role => [role,secret()])),password = secret();
  await json('roles.json',credentials); await write('postgres-password',password+'\n');
  const databaseUrl = role => `postgresql://burn_login_${role}:${credentials[role]}@database:5432/bullpad`;
  const gatewayToken = secret(),mintToken = secret(),operatorToken = secret(),workerToken = secret(),wrappingKey = randomBytes(32).toString('base64');
  const rpc = { SOL_REWARDS_RPC_URL: 'https://api.mainnet-beta.solana.com' };
  const environmentFor = config => Object.fromEntries(Object.entries(config.databaseEnv).map(([role,name]) => [name,databaseUrl(role)]));
  const common = { port: 8780,rpcUrlEnv: 'SOL_REWARDS_RPC_URL',apiTokenEnv: 'SOL_REWARDS_LAUNCH_TOKEN' };
  const gateway = { mode: 'gateway',...common,deploymentId: crypto.randomUUID(),policyTemplate: draftPolicy(),
    databaseEnv: Object.fromEntries(['reserver','launch_verifier','launch_sender'].map(role => [role,`SOL_REWARDS_${role.toUpperCase()}_DATABASE_URL`])),
    programPins: [],lookupAddresses: [],computeUnits: 600000,priorityMicroLamports: '0',allowCreation: false,allowSigning: false,allowBroadcast: false,
    signerUrl: 'http://127.0.0.1:8781',signerTokenEnv: 'SOL_REWARDS_MINT_SIGNER_TOKEN' };
  const mint = { mode: 'mint-signer',...common,port: 8781,apiTokenEnv: 'SOL_REWARDS_MINT_SIGNER_TOKEN',databaseEnv: { mint_signer: 'SOL_REWARDS_MINT_SIGNER_DATABASE_URL' },vaultDirectory: '/mint-vault',vaultKeyId: 'bullpad-mint-wrapping-v1',allowSigning: false };
  const inventory = { ...mint,mode: 'inventory',databaseEnv: { inventory: 'SOL_REWARDS_INVENTORY_DATABASE_URL' } };
  const worker = JSON.parse(await readFile(new URL('../config/worker.example.json',import.meta.url),'utf8'));
  const workerSigner = JSON.parse(await readFile(new URL('../config/signer.example.json',import.meta.url),'utf8'));
  for (const [name,config] of Object.entries({ gateway,'mint-signer': mint,inventory,worker,'worker-signer': workerSigner })) await json(`config/${name}.json`,config);
  await envFile('gateway.env',{ ...rpc,...environmentFor(gateway),SOL_REWARDS_LAUNCH_TOKEN: gatewayToken,SOL_REWARDS_MINT_SIGNER_TOKEN: mintToken });
  await envFile('mint-signer.env',{ ...rpc,...environmentFor(mint),SOL_REWARDS_MINT_SIGNER_TOKEN: mintToken,SOL_REWARDS_MINT_VAULT_KEY: wrappingKey });
  await envFile('inventory.env',{ ...rpc,...environmentFor(inventory),SOL_REWARDS_MINT_SIGNER_TOKEN: mintToken,SOL_REWARDS_MINT_VAULT_KEY: wrappingKey });
  await envFile('worker.env',{ ...rpc,...environmentFor(worker),SOL_REWARDS_OPERATOR_TOKEN: operatorToken,SOL_REWARDS_SIGNER_TOKEN: workerToken });
  await envFile('worker-signer.env',{ ...rpc,...environmentFor(workerSigner),SOL_REWARDS_SIGNER_TOKEN: workerToken,WORKER_WALLET: '' });
  await envFile('migration.env',{ SOL_REWARDS_MIGRATION_DATABASE_URL: `postgresql://postgres:${password}@database:5432/bullpad` });
  await envFile('proxy.env',{ BULLPAD_LAUNCH_DOMAIN: domain });
  await envFile('base44-launch-secrets.env',{ SOL_REWARDS_LAUNCH_URL: `https://${domain}`,SOL_REWARDS_LAUNCH_TOKEN: gatewayToken });
  // Private self-signed trust anchor for this database only. Node verifies the
  // database DNS SAN using the explicitly mounted certificate.
  await execute('openssl',['req','-x509','-newkey','rsa:3072','-nodes','-sha256','-days','365',
    '-keyout',join(directory,'tls/server.key'),'-out',join(directory,'tls/server.crt'),'-subj','/CN=database',
    '-addext','subjectAltName=DNS:database','-addext','basicConstraints=critical,CA:TRUE'],{ maxBuffer: 8192 });
  await chmod(join(directory,'tls/server.key'),0o600);
  await write('tls/ca.crt',await readFile(join(directory,'tls/server.crt')),0o644);
  paths.push(join(directory,'tls/server.key'),join(directory,'tls/server.crt'));
  if (process.getuid() === 0) for (const path of paths) await chown(path,1000,1000);
  return { deploymentId: gateway.deploymentId,ownershipReady: [0,1000].includes(process.getuid()),configurationComplete: false,creationEnabled: false,signingEnabled: false,executionEnabled: false };
}
