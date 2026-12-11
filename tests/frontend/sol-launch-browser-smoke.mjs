// Exercise the actual Vite browser bundle, without Node's implicit Buffer or any
// live wallet/RPC. The server's pinned SDK supplies the transaction fixture.
import { mkdtemp,writeFile,readFile,readdir,rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join,resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { build } from 'vite';
import { launchFixture,fixtureTable,blockhash } from '../../services/sol-rewards/test/launch-fixtures.js';
import { buildAtomicLaunch } from '../../services/sol-rewards/src/launch.js';
import { serializeLookupTables } from '../../services/sol-rewards/src/launch-registry.js';

const root = resolve(fileURLToPath(new URL('../..',import.meta.url))),directory = await mkdtemp(join(tmpdir(),'bullpad-browser-'));
let server,chrome,timer;
try {
  const f = await launchFixture(),table = await fixtureTable(f),prepared = await buildAtomicLaunch({ ...f,blockhash,lookupTables: [table] });
  const fixture = { ...f,messageHash: prepared.messageHash,stage: prepared.stage,wire: Buffer.from(prepared.transaction.serialize()).toString('base64'),tables: serializeLookupTables([table]) };
  await writeFile(join(directory,'index.html'),`<!doctype html><html><body>RUNNING<script>
    globalThis.reportResult=async message=>{document.body.textContent=message;await fetch('/result',{method:'POST',body:message});};
    globalThis.reportStage=stage=>fetch('/stage',{method:'POST',body:stage});
    reportStage('page_loaded');
    addEventListener('error',event=>reportResult('BROWSER_SDK_REVIEW_FAILED:'+event.message));
    addEventListener('unhandledrejection',event=>reportResult('BROWSER_SDK_REVIEW_FAILED:'+event.reason));
  </script><script type="module">
    import { loadSolLaunchSdk } from '/src/lib/solRewardsSdk.js';
    import { createSolLaunchReviewer } from '/src/lib/solRewardsLaunchReview.js';
    try {
      const f=${JSON.stringify(fixture)};
      await reportStage('loading_sdk');
      const sdk=await loadSolLaunchSdk();
      await reportStage('reviewing_transaction');
      const tables=f.tables.map(s=>new sdk.web3.AddressLookupTableAccount({key:new sdk.web3.PublicKey(s.address),state:{authority:undefined,addresses:s.addresses.map(a=>new sdk.web3.PublicKey(a)),deactivationSlot:BigInt(s.deactivationSlot),lastExtendedSlot:s.lastExtendedSlot,lastExtendedSlotStartIndex:s.lastExtendedSlotStartIndex}}));
      const transaction=sdk.web3.VersionedTransaction.deserialize(Uint8Array.from(atob(f.wire),c=>c.charCodeAt(0)));
      await createSolLaunchReviewer(sdk).review({...f,transaction,walletAddress:f.intent.walletAddress,lookupTables:tables,expectedMessageHash:f.messageHash});
      await reportResult('BROWSER_SDK_REVIEW_PASSED');
    } catch(error) { await reportResult('BROWSER_SDK_REVIEW_FAILED:'+error.message); }
  </script></body></html>`);
  await build({ root: directory,resolve: { alias: { '/src': join(root,'src') } },configFile: false,base: './',logLevel: 'silent',build: { outDir: join(directory,'dist'),emptyOutDir: true,rollupOptions: { input: join(directory,'index.html') } } });
  const files = await readdir(join(directory,'dist'),{ recursive: true,withFileTypes: true });
  const assets = new Map(files.filter(file=>file.isFile()).map(file=>{
    const path = join(file.parentPath,file.name),name = path.slice(join(directory,'dist').length);
    return [name,path];
  }));
  assert.ok(assets.has('/index.html'));
  let report,fail,stderr = '',stage = 'starting_chrome',assetCount = 0;
  const result = new Promise((resolve,reject)=>{ report = resolve; fail = reject; });
  server = createServer(async(req,res)=>{
    try {
      if(req.method==='POST' && ['/result','/stage'].includes(req.url)) {
        let message = '';
        for await(const chunk of req) { message += chunk; if(message.length>8192) throw new Error('Oversized browser result'); }
        res.writeHead(204).end();
        if(req.url==='/stage') stage = message.slice(0,64); else report(message);
        return;
      }
      const path = assets.get(req.url==='/' ? '/index.html' : req.url);
      if(req.method!=='GET' || !path) { res.writeHead(404).end(); return; }
      assetCount++;
      res.setHeader('Content-Type',path.endsWith('.html') ? 'text/html' : 'text/javascript');
      res.end(await readFile(path));
    } catch(error) { res.writeHead(500).end(); fail(error); }
  });
  server.listen(0,'127.0.0.1'); await once(server,'listening');
  // Wait for the actual asynchronous SDK/crypto result. A Chrome virtual clock
  // can expire while a dynamic import or WebCrypto operation is still pending.
  chrome = spawn(process.env.CHROMIUM_PATH || 'chromium',[
    '--headless','--no-sandbox','--disable-gpu','--disable-dev-shm-usage',
    '--disable-background-networking','--disable-component-update','--disable-default-apps','--disable-extensions','--disable-sync',
    '--disable-features=MediaRouter,OptimizationHints,Translate','--no-first-run','--no-default-browser-check',
    '--password-store=basic','--use-mock-keychain','--no-proxy-server',
    `--user-data-dir=${join(directory,'profile')}`,`http://127.0.0.1:${server.address().port}/`,
  ],{ stdio: ['ignore','ignore','pipe'] });
  chrome.stderr.on('data',chunk=>{ stderr = (stderr+chunk).slice(-8192); });
  chrome.once('error',fail);
  chrome.once('exit',code=>fail(new Error(`Chrome exited before completion (${code}): ${stderr}`)));
  timer = setTimeout(()=>fail(new Error(`Browser SDK review timed out at ${stage} after ${assetCount} asset requests: ${stderr}`)),120000);
  assert.equal(await result,'BROWSER_SDK_REVIEW_PASSED');
  console.info('Browser SDK review passed in Chromium. No live RPC or wallet was used.');
} finally {
  clearTimeout(timer);
  if(chrome?.pid && chrome.exitCode===null) {
    const exited = once(chrome,'exit'); chrome.kill('SIGTERM');
    const killTimer = setTimeout(()=>chrome.kill('SIGKILL'),5000);
    await exited; clearTimeout(killTimer);
  }
  if(server) { server.closeAllConnections(); await new Promise(resolve=>server.close(resolve)); }
  // Chrome's child processes can finish profile writes just after parent exit.
  await rm(directory,{ recursive: true,force: true,maxRetries: 10,retryDelay: 100 });
}
