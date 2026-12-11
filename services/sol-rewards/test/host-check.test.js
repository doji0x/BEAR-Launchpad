import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp,readFile,writeFile,rm,chmod,symlink,rename,readdir,stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { Keypair } from '@solana/web3.js';
import { prepareHost } from '../src/host-setup.js';
import { inspectHostConfiguration,parseHostEnvironment } from '../src/host-check.js';
import { programFixtures } from './launch-fixtures.js';
import { completePolicy,publicKey } from './fixtures.js';

const domain = 'launch.usebullpad.fun';
async function setup(t,{ complete = false } = {}) {
  const temp = await mkdtemp(join(tmpdir(),'bullpad-host-check-')),directory = join(temp,'private');
  t.after(() => rm(temp,{ recursive: true,force: true }));
  await prepareHost(directory,{ domain });
  const read = name => readFile(join(directory,name),'utf8');
  const write = (name,value) => writeFile(join(directory,name),value,{ mode: 0o600 });
  const update = async (name,change) => { const config = JSON.parse(await read(`config/${name}.json`)); change(config); await write(`config/${name}.json`,JSON.stringify(config)); };
  if (complete) {
    const worker = Keypair.generate(),workerAddress = worker.publicKey.toBase58();
    const pins = (await programFixtures()).pins;
    await update('gateway',config => Object.assign(config,{ policyTemplate: { ...completePolicy(),workerAddress,officialMint: null },programPins: pins,lookupAddresses: [publicKey('host-lookup')] }));
    await update('worker',config => Object.assign(config,{ workerAddress,lookupAddresses: [publicKey('worker-lookup')] }));
    await update('worker-signer',config => Object.assign(config,{ workerAddress }));
    await write('worker-signer.env',(await read('worker-signer.env')).replace('WORKER_WALLET=','WORKER_WALLET='+JSON.stringify([...worker.secretKey])));
    worker.secretKey.fill(0);
  }
  return { directory,read,write,update,check: options => inspectHostConfiguration(directory,{ domain,ownerUid: process.getuid() === 0 ? 1000 : process.getuid(),...options }) };
}
const failed = (result,name) => assert.equal(result.checks.find(row => row.name === name)?.ok,false,name);

test('host setup applies the hostname consistently and rejects injection before creating any directory',async t => {
  const f = await setup(t);
  assert.equal(parseHostEnvironment(await f.read('proxy.env')).BULLPAD_LAUNCH_DOMAIN,domain);
  assert.equal(parseHostEnvironment(await f.read('base44-launch-secrets.env')).SOL_REWARDS_LAUNCH_URL,`https://${domain}`);
  for (const value of ['https://launch.usebullpad.fun','launch.usebullpad.fun:443','host\nWORKER_WALLET=oops','${SECRET}.fun','host/{bad}','localhost','127.0.0.1','bad..fun','-bad.fun','bad-.fun','UPPER.fun']) {
    const target = join(f.directory,'not-created');
    await assert.rejects(prepareHost(target,{ domain: value }),/HOST_DOMAIN_INVALID/);
    await assert.rejects(stat(target),{ code: 'ENOENT' });
  }
});

test('fresh generated configuration reports omissions without exposing secrets or changing activation',async t => {
  const f = await setup(t),result = await f.check(),text = JSON.stringify(result);
  assert.equal(result.configurationReady,false); assert.equal(result.productionReady,false);
  failed(result,'gateway_configuration'); failed(result,'worker_key_and_policy');
  assert.ok(Object.values(result.activation).every(value => value === false));
  assert.ok(!text.includes(parseHostEnvironment(await f.read('mint-signer.env')).SOL_REWARDS_MINT_VAULT_KEY));
  assert.ok(!text.includes(parseHostEnvironment(await f.read('gateway.env')).SOL_REWARDS_LAUNCH_TOKEN));
});

test('complete offline configuration passes without claiming live readiness or modifying files',async t => {
  const f = await setup(t,{ complete: true });
  async function snapshot(directory) {
    const result = {};
    for (const entry of await readdir(directory,{ withFileTypes: true })) {
      const path = join(directory,entry.name);
      result[entry.name] = entry.isDirectory() ? await snapshot(path) : { hash: createHash('sha256').update(await readFile(path)).digest('hex'),modified: (await stat(path)).mtimeMs };
    }
    return result;
  }
  const before = await snapshot(f.directory),result = await f.check();
  assert.equal(result.configurationReady,true,JSON.stringify(result.checks)); assert.equal(result.productionReady,false);
  assert.ok(result.notChecked.includes('mainnet_programs_and_lookup_tables'));
  assert.ok(Object.values(result.activation).every(value => value === false));
  assert.deepEqual(await snapshot(f.directory),before);
});

test('offline checks detect crossed credentials, worker mismatch, wrapping mismatch and stale certificates',async t => {
  const f = await setup(t,{ complete: true });
  const cases = [
    ['base44-launch-secrets.env',text => text.replace(`https://${domain}`,'https://wrong.example.com'),'domain_and_base44_bridge'],
    ['mint-signer.env',text => text.replace(/SOL_REWARDS_MINT_SIGNER_TOKEN=[a-f0-9]+/,'SOL_REWARDS_MINT_SIGNER_TOKEN='+'a'.repeat(64)),'private_service_links'],
    ['worker-signer.env',text => text.replace(/WORKER_WALLET=.*/,'WORKER_WALLET='+JSON.stringify([...Keypair.generate().secretKey])),'worker_key_and_policy'],
    ['inventory.env',text => text.replace(/SOL_REWARDS_MINT_VAULT_KEY=.*/,'SOL_REWARDS_MINT_VAULT_KEY='+Buffer.alloc(32,7).toString('base64')),'mint_wrapping'],
    ['gateway.env',text => text.replace(/burn_login_reserver:[a-f0-9]+/,'burn_login_reserver:'+'b'.repeat(64)),'database_credentials_and_tls_policy'],
    ['worker.env',text => text+'WORKER_WALLET=PRIVATE_SENTINEL\n','worker_configuration'],
    ['worker.env',text => text+'NODE_OPTIONS=--import=PRIVATE_SENTINEL\n','worker_configuration'],
    ['config/gateway.json',text => text.replace('"mode":"gateway"','"mode":"mint-signer"'),'gateway_configuration'],
  ];
  for (const [name,change,expected] of cases) await t.test(expected+' '+name,async () => {
    const original = await f.read(name);
    try {
      await f.write(name,change(original)); const result = await f.check();
      assert.equal(result.configurationReady,false); failed(result,expected);
      assert.ok(!JSON.stringify(result).includes('PRIVATE_SENTINEL'));
    } finally { await f.write(name,original); }
  });
  failed(await f.check({ now: Date.now()+360*86400000 }),'database_certificate');
  failed(await f.check({ domain: 'launch.example.invalid' }),'domain_and_base44_bridge');
  failed(await f.check({ ownerUid: 2147483647 }),'private_directory');
  await f.update('worker',config => { config.lookupAddresses = []; });
  failed(await f.check(),'worker_key_and_policy');
});

test('host checks refuse public private files and symlinked configuration',async t => {
  const f = await setup(t,{ complete: true }),path = join(f.directory,'gateway.env');
  await chmod(path,0o644); failed(await f.check(),'gateway_configuration'); await chmod(path,0o600);
  await rename(path,path+'.original'); await symlink(path+'.original',path);
  failed(await f.check(),'gateway_configuration');
  await chmod(join(f.directory,'mint-vault'),0o755); failed(await f.check(),'private_directory');
});

test('environment parsing rejects ambiguous Compose values and duplicate names',() => {
  assert.equal(parseHostEnvironment('WORKER_WALLET=[1, 2]\nRPC=https://rpc.example.com/?api-key=abc\n').RPC,'https://rpc.example.com/?api-key=abc');
  for (const input of ['A=1\nA=2\n','A=${PRIVATE_SENTINEL}\n','A="PRIVATE_SENTINEL"\n','A=abc #comment\n','export A=abc\n','A= abc\n','A=abc\r\n','A=abc\\def\n','A=\x00\n']) {
    assert.throws(() => parseHostEnvironment(input),error => error.message === 'HOST_CHECK_FAILED');
  }
});
