// Current App routes, auth guards, Phantom provider, launch hook, form and saved
// status code. All network, signing, key generation and upload boundaries fail
// closed unless a test explicitly supplies a read-only response.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const React = require('react');
const Renderer = require('react-test-renderer');
const Router = require('react-router-dom');
const ts = require('typescript');
const { act } = Renderer;
const root = path.resolve(__dirname, '../..');
const address = '11111111111111111111111111111111';
const mint = 'So11111111111111111111111111111111111111112';
const saved = { requestId: 'saved-request', walletAddress: address, coinMint: mint,
  name: 'Saved coin', symbol: 'SAVE', status: 'pending', signature: 'saved-signature' };
const flatten = node => typeof node === 'string' ? node : (Array.isArray(node) ? node : node?.children || []).map(flatten).join('');
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };

async function harness(t, options = {}) {
  const effects = [], reads = [], hostedReads = [], data = new Map();
  const blocked = name => (...args) => { effects.push({ name, args }); throw new Error(`Forbidden side effect: ${name}`); };
  const provider = new EventEmitter();
  Object.assign(provider, {
    isPhantom: true, publicKey: options.connected ? address : null,
    connect: async ({ onlyIfTrusted } = {}) => {
      if (onlyIfTrusted && !provider.publicKey) throw new Error('Not trusted');
      provider.publicKey = address; return { publicKey: address };
    },
    disconnect: async () => { provider.publicKey = null; provider.emit('disconnect'); },
    signMessage: blocked('signMessage'), signTransaction: blocked('signTransaction'),
    signAndSendTransaction: blocked('signAndSendTransaction'), request: blocked('request'),
  });
  if (options.saved) data.set(`curated:launches:${address}`, typeof options.saved === 'string' ? options.saved : JSON.stringify(options.saved));
  const old = Object.fromEntries(['window', 'localStorage', 'navigator', 'fetch'].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries({
    window: { phantom: { solana: provider }, open: blocked('window.open') },
    localStorage: { getItem: key => data.get(key) ?? null, setItem: (key, value) => data.set(key, value), removeItem: key => data.delete(key) },
    navigator: { locks: { request: async (name, _options, run) => run({ name }) } },
    fetch: blocked('fetch'),
  })) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  const api = { functions: { invoke: async (name, body) => {
    reads.push(body);
    assert.equal(name, 'publicPumpLaunch');
    if (body.action === 'options') {
      if (options.settingsGate) await options.settingsGate.promise;
      if (options.settingsError) throw new Error('Settings unavailable');
      return { data: { pairs: [{ mint, symbol: 'SOL' }], launchEnabled: false,
        fixedRewardPolicy: true, reason: 'New launches are paused.', ...options.settings } };
    }
    if (body.action === 'resume') return { data: { attempts: [] } };
    if (body.action === 'check') {
      if (options.checkGate) await options.checkGate.promise;
      if (options.checkError) throw new Error('Status unavailable');
      return { data: { attempt: { ...saved, status: options.finalStatus || 'pending' } } };
    }
    return blocked(`backend:${body.action}`)();
  } }, integrations: { Core: { UploadPublicFile: blocked('upload') } } };
  const auth = { isAuthenticated: options.role !== 'anonymous', user: { role: options.role || 'admin' },
    isLoadingAuth: false, isLoadingPublicSettings: false, authChecked: true, authError: null,
    navigateToLogin: blocked('auth redirect'), checkUserAuth: blocked('auth refresh') };
  let current, view;
  const real = new Set(['src/App.jsx', 'src/pages/LaunchCoin.jsx', 'src/components/AdminOnlyRoute.jsx',
    'src/components/ProtectedRoute.jsx', 'src/components/launch/UnifiedLaunchForm.jsx',
    'src/components/launch/SavedLaunches.jsx', 'src/components/launch/SolRewardsLaunchForm.jsx', 'src/components/wallet/WalletButton.jsx']);
  const cache = new Map();
  function load(filename) {
    let file = path.resolve(root, filename);
    if (!path.extname(file)) file += fs.existsSync(file + '.jsx') ? '.jsx' : '.js';
    if (cache.has(file)) return cache.get(file).exports;
    const mod = { exports: {} }; cache.set(file, mod);
    const code = ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: {
      module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX,
    } }).outputText;
    function customRequire(name) {
      if (['react', 'react/jsx-runtime'].includes(name)) return require(name);
      if (name === 'react-router-dom') return { ...Router, BrowserRouter: ({ children }) =>
        React.createElement(Router.MemoryRouter, { initialEntries: [options.route || '/launch-coin'],
          future: { v7_startTransition: true, v7_relativeSplatPath: true } }, children) };
      if (name === '@tanstack/react-query') return { QueryClientProvider: ({ children }) => children };
      if (name === '@/lib/query-client') return { queryClientInstance: {} };
      if (name === '@/lib/AuthContext') return { AuthProvider: ({ children }) => children, useAuth: () => auth };
      if (name === '@/api/base44Client') return { base44: api };
      if (name === '@/lib/solRewardsBrowser') return {
        invokeSolLaunch: async body => { hostedReads.push(body); if (body.action === 'history') return { attempts: [], historyVerified: false }; assert.equal(body.action,'options'); if (options.settingsGate) await options.settingsGate.promise; if (options.settingsError) throw new Error('Unavailable'); return { launchEnabled: false, hosted: true }; },
        loadSolLaunchSdk: blocked('new launch SDK'),reviewConnection: blocked('review RPC'),readSolLaunches: () => [],
        saveSolLaunch: blocked('new launch storage'),uploadSolMetadata: blocked('new launch upload'),
      };
      if (name === '@/lib/launchMintKey') return { launchMintKey: blocked('mint key'),
        removeLaunchMintKey: blocked('delete key'), hasLaunchMintKey: blocked('read key') };
      if (name === '@solana/web3.js') return { VersionedTransaction: { deserialize: blocked('decode transaction') }, PublicKey: blocked('public key') };
      if (name === 'tweetnacl') return { sign: { detached: { verify: blocked('signature verification') } } };
      if (name === '@/hooks/useUnifiedLaunch') {
        const useLaunch = load('src/hooks/useUnifiedLaunch.js').default;
        return { __esModule: true, default: (...args) => { current = useLaunch(...args); return current; } };
      }
      if (name === 'lucide-react') return new Proxy({}, { get: () => () => null });
      if (name.endsWith('/ui/button')) return { Button: ({ asChild, variant, size, ...props }) => React.createElement('button', props) };
      if (name.endsWith('/ui/input')) return { Input: props => React.createElement('input', props) };
      if (name.endsWith('/ui/label')) return { Label: props => React.createElement('label', props) };
      if (name.endsWith('/ui/alert-dialog')) return new Proxy({}, { get: (_, key) => key === 'AlertDialogAction'
        ? props => React.createElement('button', props) : ({ children }) => children });
      const relative = name.startsWith('@/') ? 'src/' + name.slice(2) :
        name.startsWith('.') ? path.relative(root, path.resolve(path.dirname(file), name)) : null;
      if (relative) {
        const resolved = path.extname(relative) ? relative : relative + (fs.existsSync(path.join(root, relative + '.jsx')) ? '.jsx' : '.js');
        if ((resolved.includes('/pages/') || resolved.includes('/components/')) && !real.has(resolved)) {
          return { __esModule: true, default: () => React.createElement('span', null, path.basename(resolved, '.jsx')), Toaster: () => null };
        }
        if (resolved === 'src/lib/PageNotFound.jsx') return { __esModule: true, default: () => React.createElement('span', null, 'Not found') };
        return load(resolved);
      }
      throw new Error(`Unexpected dependency: ${name}`);
    }
    new Function('require', 'module', 'exports', code)(customRequire, mod, mod.exports);
    return mod.exports;
  }
  t.after(async () => {
    await act(async () => view?.unmount());
    for (const [key, descriptor] of Object.entries(old)) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor); else delete globalThis[key];
    }
    assert.deepEqual(effects, [], 'No signing, uploads, key changes or unexpected requests');
  });
  const App = load('src/App.jsx').default;
  await act(async () => { view = Renderer.create(React.createElement(App)); });
  return { view, state: () => current, reads, hostedReads, data, provider,
    text: () => flatten(view.toJSON()),
    submit: () => view.root.findByType('form').props.onSubmit({ preventDefault() {} }),
    button: () => view.root.findAllByType('button').find(node => node.props.type === 'submit') };
}

for (const route of ['/launch-coin', '/launch', '/atomic-v1']) {
  test(`${route} reaches the paused admin form without signing`, async t => {
    const h = await harness(t, { route });
    assert.equal(h.button().props.disabled, true);
    assert.match(h.text(), /New launches are paused/);
    assert.match(h.text(), /10% of creator rewards to treasury and 90% to the worker/);
    assert.match(h.text(), /15% of gross rewards to the official coin’s buy and burn, 74% to this coin’s buy and burn, and 1%/);
    assert.match(h.text(), /New coins pair with SOL/);
    assert.doesNotMatch(h.text(), /80%/);
    await act(async () => { await h.submit(); await h.submit(); });
    assert.match(h.text(), /Connect Phantom on Mainnet/);
    assert.deepEqual(h.reads.map(row => row.action), ['options']);
  });
}
for (const role of ['anonymous']) {
  test(`${role} cannot mount the admin launch page through any launch alias`, async t => {
    for (const route of ['/launch-coin', '/launch', '/atomic-v1']) await t.test(route, async t => {
      const h = await harness(t, { route, role });
      assert.equal(h.state(), undefined);
      assert.equal(h.view.root.findAllByType('form').length, 0);
      assert.deepEqual(h.reads, []);
      assert.match(h.text(), role === 'anonymous' ? /Login/ : /Home/);
    });
  });
}
test('signed-in users can review every launch alias without accessing historical admin actions', async t => {
  for (const route of ['/launch-coin', '/launch', '/atomic-v1']) await t.test(route, async t => {
    const h = await harness(t, { route, role: 'user' });
    assert.equal(h.button().props.disabled, true);
    assert.match(h.text(), /Launch paused/);
    assert.deepEqual(h.reads, []);
    assert.deepEqual(h.hostedReads.map(row => row.action), ['options']);
    await act(async () => h.state().launch({ preventDefault() {} }));
    assert.deepEqual(h.reads, []);
  });
});
test('paused readiness can be refreshed without signing or changing saved history', async t => {
  const h = await harness(t, { role: 'user' });
  const refresh = h.view.root.findAllByType('button').find(node => flatten(node.toJSON?.() || node.props.children) === 'Refresh readiness');
  await act(async () => refresh.props.onClick());
  assert.deepEqual(h.hostedReads.map(row => row.action), ['options', 'options']);
  assert.equal(h.button().props.disabled, true);
});
test('loading and failed settings keep the form disabled', async t => {
  const gate = deferred(), h = await harness(t, { settingsGate: gate, settingsError: true });
  assert.equal(h.button().props.disabled, true);
  await act(async () => gate.resolve());
  assert.equal(h.button().props.disabled, true);
  assert.match(h.text(), /Settings unavailable/);
  assert.match(h.text(), /BASE44 \/ UNAVAILABLE/);
  assert.equal(flatten(h.button().props.children), 'Launch unavailable');
});
test('direct hook calls cannot revive creation, reward editing or deletion even with stale enabled settings', async t => {
  const h = await harness(t, { connected: true, settings: { launchEnabled: true, fixedRewardPolicy: true } });
  await act(async () => h.state().launch({ preventDefault() {} }));
  assert.match(h.state().error, /paused/);
  await act(async () => h.state().rewards());
  assert.match(h.state().error, /reward changes are retired/);
  await act(async () => h.state().remove(saved));
  assert.match(h.state().error, /deletion is retired/);
  assert.deepEqual(h.reads.map(row => row.action), ['options', 'resume']);
});
test('saved confirmation updates and persists the original signature without signing', async t => {
  const h = await harness(t, { connected: true, saved: [saved], finalStatus: 'confirmed' });
  assert.equal(h.state().attempts.length, 1);
  await act(async () => h.state().resume(h.state().attempts[0]));
  assert.equal(h.state().result.signature, saved.signature);
  assert.equal(h.state().result.status, 'confirmed');
  assert.equal(h.state().attempts.length, 0);
  assert.equal(JSON.parse(h.data.get(`curated:launches:${address}`))[0].signature, saved.signature);
  assert.deepEqual(h.reads.at(-1), { network: 'mainnet-beta', action: 'check', requestId: saved.requestId, walletAddress: address, signature: saved.signature });
});
test('duplicate saved-status actions share the in-flight guard and pending attempts remain paused', async t => {
  const gate = deferred(), h = await harness(t, { connected: true, saved: [saved], checkGate: gate });
  let pending;
  await act(async () => { pending = h.state().resume(saved); await h.state().resume(saved); });
  assert.equal(h.reads.filter(row => row.action === 'check').length, 1);
  await act(async () => { gate.resolve(); await pending; });
  assert.match(h.state().error, /paused/);
  assert.equal(h.state().attempts[0].signature, saved.signature);
});
test('failed status reads retain the saved transaction', async t => {
  const h = await harness(t, { connected: true, saved: [saved], checkError: true });
  await act(async () => h.state().check(saved));
  assert.match(h.state().error, /Status unavailable/);
  assert.deepEqual(JSON.parse(h.data.get(`curated:launches:${address}`)), [saved]);
});
test('a different wallet cannot resume another wallet’s saved attempt', async t => {
  const h = await harness(t, { connected: true, saved: [saved] });
  await act(async () => h.provider.emit('accountChanged', mint));
  await act(async () => h.state().resume(saved));
  assert.match(h.state().error, /original launch wallet/);
  assert.equal(h.reads.some(row => row.action === 'check'), false);
});
test('corrupt saved history is preserved and never replaced with a new mint', async t => {
  const h = await harness(t, { connected: true, saved: '{corrupt' });
  assert.ok(h.state().error);
  assert.equal(h.data.get(`curated:launches:${address}`), '{corrupt');
});
