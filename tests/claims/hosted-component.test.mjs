import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import React from 'react';
import { create, act } from 'react-test-renderer';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@/api/base44Client') return { url: new URL('./mockBase44.mjs', import.meta.url).href, shortCircuit: true };
    const url = specifier.startsWith('@/') ? new URL(`../../src/${specifier.slice(2)}`, import.meta.url) : specifier.startsWith('.') && context.parentURL ? new URL(specifier, context.parentURL) : null;
    if (url?.protocol === 'file:' && !existsSync(url)) for (const ext of ['.js', '.jsx']) if (existsSync(`${fileURLToPath(url)}${ext}`)) return { url: `${url.href}${ext}`, shortCircuit: true };
    return nextResolve(specifier.startsWith('@/') ? url.href : specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.endsWith('.jsx')) return { format: 'module', source: ts.transpileModule(readFileSync(new URL(url), 'utf8'), {
      compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    }).outputText, shortCircuit: true };
    return nextLoad(url, context);
  },
});
globalThis.window = { self: null, top: null };
const { default: AdminBuybacks } = await import('../../src/pages/AdminBuybacks.jsx');
const { displaySol, inputLamports } = await import('../../src/lib/hostedRewards.js');
const { hostedData } = await import('../../services/sol-rewards/test/hosted-fixtures.js');
const { publicHostedState } = await import('../../base44/shared/solRewards/hostedCore.js');
const flush = async () => { for (let i = 0; i < 4; i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); }); };
const text = node => typeof node === 'string' ? node : (node?.children || []).map(text).join('');
const button = (view, label) => view.root.findAllByType('button').find(node => text(node) === label);
async function mount(t, { configured = true, enabled = false, role = 'admin' } = {}) {
  const data = publicHostedState({ solRewards: configured ? hostedData() : null, solRewardsEnabled: enabled });
  const state = { data, requests: [], failStatus: false, runGate: null };
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { retry: false } } });
  globalThis.claimTestApi = { auth: { me: async () => ({ role }) }, functions: { invoke: async (name, body) => {
    state.requests.push({ name, body }); assert.equal(name, 'solRewardsWorker', 'legacy wallet must not load automatically');
    if (body.action === 'status' && state.failStatus) throw new Error('Status unavailable');
    if (body.action === 'setEnabled') state.data = { ...state.data, enabled: body.enabled };
    if (body.action === 'run' && state.runGate) await state.runGate;
    return { data: structuredClone(state.data) };
  } } };
  let view;
  await act(async () => { view = create(React.createElement(QueryClientProvider, { client }, React.createElement(MemoryRouter, null, React.createElement(AdminBuybacks)))); });
  t.after(async () => { await act(async () => view.unmount()); client.clear(); });
  await flush(); return { view, state, client };
}
test('hosted dashboard loads current rewards without the historical signer or a spending action', async t => {
  const { view, state } = await mount(t);
  assert.match(text(view.toJSON()), /10% treasury · 15% official coin burn · 74% source coin burn · 1% operations/);
  assert.ok(state.requests.every(row => row.body.action === 'status'));
  assert.equal(button(view, 'Enable automation').props.disabled, false);
  assert.equal(button(view, 'Check saved transaction').props.disabled, true);
});
test('pause stays available during a long running cycle and sends its own request', async t => {
  const { view, state } = await mount(t, { enabled: true });
  let release; state.runGate = new Promise(resolve => { release = resolve; });
  await act(async () => button(view, 'Run cycle now').props.onClick()); await flush();
  assert.equal(button(view, 'Pause automation').props.disabled, false);
  await act(async () => button(view, 'Pause automation').props.onClick()); await flush();
  assert.ok(state.requests.some(row => row.body.action === 'setEnabled' && row.body.enabled === false));
  await act(async () => release()); await flush();
  assert.match(text(view.toJSON()), /Paused/);
});
test('failed status refresh disables stale enable and run controls, and successful refresh restores them', async t => {
  const { view, state, client } = await mount(t);
  state.failStatus = true;
  await act(async () => client.invalidateQueries({ queryKey: ['hosted-sol-rewards'] })); await flush();
  assert.equal(button(view, 'Enable automation').props.disabled, true);
  assert.match(text(view.toJSON()), /Status unavailable/);
  state.failStatus = false;
  await act(async () => button(view, 'Refresh rewards').props.onClick()); await flush();
  assert.equal(button(view, 'Enable automation').props.disabled, false);
});
test('settings save exact lamports and never enable or run automation implicitly', async t => {
  const { view, state } = await mount(t, { configured: false });
  const mint = view.root.findAllByType('input')[0];
  await act(async () => mint.props.onChange({ target: { value: hostedData().config.policy.officialMint } }));
  await act(async () => view.root.findByType('form').props.onSubmit({ preventDefault() {} })); await flush();
  const calls = state.requests.filter(row => row.body.action !== 'status');
  assert.equal(calls.length, 1); assert.equal(calls[0].body.action, 'configure');
  assert.equal(calls[0].body.settings.maximumCycleSpendLamports, '10000000');
  assert.equal(calls[0].body.settings.maximumPriorityFeeLamports, '5000');
});
test('non-admin users cannot load the reward controls or call the service', async t => {
  const { view, state } = await mount(t, { role: 'user' });
  assert.match(text(view.toJSON()), /Admin access required/); assert.deepEqual(state.requests, []);
});
test('SOL amounts never pass through floating point', () => {
  assert.equal(displaySol('18446744073709551615'), '18446744073.709551615');
  assert.equal(inputLamports('18446744073.709551615'), '18446744073709551615');
  assert.throws(() => inputLamports('0.0000000001')); assert.throws(() => inputLamports('1e3'));
});
