// Exercise the actual Vite browser bundle, without Node's implicit Buffer or any
// live wallet/RPC. The server's pinned SDK supplies the transaction fixture.
import { mkdtemp,writeFile,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join,resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import assert from 'node:assert/strict';
import { build } from 'vite';
import { launchFixture,fixtureTable,blockhash } from '../../services/sol-rewards/test/launch-fixtures.js';
import { buildAtomicLaunch } from '../../services/sol-rewards/src/launch.js';
import { serializeLookupTables } from '../../services/sol-rewards/src/launch-registry.js';

const root = resolve(fileURLToPath(new URL('../..',import.meta.url))),directory = await mkdtemp(join(tmpdir(),'bullpad-browser-'));
try {
  const f = await launchFixture(),table = await fixtureTable(f),prepared = await buildAtomicLaunch({ ...f,blockhash,lookupTables: [table] });
  const fixture = { ...f,messageHash: prepared.messageHash,stage: prepared.stage,wire: Buffer.from(prepared.transaction.serialize()).toString('base64'),tables: serializeLookupTables([table]) };
  await writeFile(join(directory,'index.html'),`<!doctype html><html><body>RUNNING<script type="module">
    import { loadSolLaunchSdk } from '/src/lib/solRewardsSdk.js';
    import { createSolLaunchReviewer } from '/src/lib/solRewardsLaunchReview.js';
    try {
      const f=${JSON.stringify(fixture)},sdk=await loadSolLaunchSdk();
      const tables=f.tables.map(s=>new sdk.web3.AddressLookupTableAccount({key:new sdk.web3.PublicKey(s.address),state:{authority:undefined,addresses:s.addresses.map(a=>new sdk.web3.PublicKey(a)),deactivationSlot:BigInt(s.deactivationSlot),lastExtendedSlot:s.lastExtendedSlot,lastExtendedSlotStartIndex:s.lastExtendedSlotStartIndex}}));
      const transaction=sdk.web3.VersionedTransaction.deserialize(Uint8Array.from(atob(f.wire),c=>c.charCodeAt(0)));
      await createSolLaunchReviewer(sdk).review({...f,transaction,walletAddress:f.intent.walletAddress,lookupTables:tables,expectedMessageHash:f.messageHash});
      document.body.textContent='BROWSER_SDK_REVIEW_PASSED';
    } catch(error) { document.body.textContent='BROWSER_SDK_REVIEW_FAILED:'+error.message; }
  </script></body></html>`);
  await build({ root: directory,resolve: { alias: { '/src': join(root,'src') } },configFile: false,base: './',logLevel: 'silent',build: { outDir: join(directory,'dist'),emptyOutDir: true,rollupOptions: { input: join(directory,'index.html') } } });
  const html = join(directory,'dist',resolve(directory).slice(1),'index.html');
  // Vite preserves the input's path relative to root when it is outside root.
  const { readdir } = await import('node:fs/promises');
  const files = await readdir(join(directory,'dist'),{ recursive: true });
  const entry = files.find(name=>name.endsWith('.html')); assert.ok(entry,html);
  const { stdout } = await promisify(execFile)(process.env.CHROMIUM_PATH || 'chromium',['--headless','--no-sandbox','--disable-gpu','--disable-dev-shm-usage','--allow-file-access-from-files','--virtual-time-budget=10000','--dump-dom',`file://${join(directory,'dist',entry)}`],{ timeout: 45000,maxBuffer: 1000000 });
  assert.match(stdout,/<body>BROWSER_SDK_REVIEW_PASSED<\/body>/);
  console.info('Browser SDK review passed in Chromium. No live RPC or wallet was used.');
} finally { await rm(directory,{ recursive: true,force: true }); }
