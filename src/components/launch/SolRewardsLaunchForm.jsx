import React, { useEffect,useRef,useState } from 'react';
import { createSolLaunchClient,solLamports } from '@/lib/solRewardsLaunchClient';
import { invokeSolLaunch,loadSolLaunchSdk,reviewConnection,readSolLaunches,saveSolLaunch,uploadSolMetadata } from '@/lib/solRewardsBrowser';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';

import { canClear, clearSolLaunch, isCleared } from '@/lib/clearSolLaunch';

const messages = {
  HOSTED_LAUNCH_PAUSED: 'The original signing record is unavailable. Keep this attempt for recovery.',
  CHAIN_CHECK_FAILED: 'Could not check Solana. Keep the original transaction and try again later.',
  MINT_RESERVATION_NOT_FOUND: 'No matching server reservation was confirmed. The saved attempt was kept.',
  MINT_RETIREMENT_NOT_AVAILABLE: 'This attempt cannot be retired. Keep it for recovery.',
  SIGNED_MINT_RECONCILIATION_REQUIRED: 'Signing has started. Check the saved launch instead of clearing it.',
  FIRST_BUY_UNAVAILABLE: 'An initial buy is unavailable for the current protocol settings. Enter 0 to create without buying.',
  FIRST_BUY_REQUIRES_SEPARATE_APPROVAL: 'The initial buy cannot fit with creation and the reward lock. Enter 0 to create without buying.',
  BULL_INVENTORY_EMPTY: 'No BULL mint is ready. Refill the encrypted mint inventory before continuing.',
  OFFICIAL_LAUNCH_NOT_FINALIZED: 'The official coin needs a finalized, verified reward lock first.',
  OFFICIAL_LAUNCH_IN_PROGRESS: 'An official coin is already reserved. Continue that saved launch.',
  LAUNCH_CHALLENGE_EXPIRED: 'Wallet authorization expired. Retire the unsigned attempt before starting a replacement.',
  LAUNCH_APPROVAL_EXPIRED: 'This transaction expired. Check its saved status before retiring an unsigned attempt.',
  MINT_RESERVATION_EXPIRED: 'This reservation expired. Retire the unsigned attempt before reserving another mint.',
  LAUNCH_GATEWAY_UNAVAILABLE: 'The launch service is unavailable. Keep the saved attempt and check it before retrying.',
};
const phaseLabels = { local: 'Saved draft',reserved: 'Mint reserved',prepared: 'Prepared for wallet submission',signing: 'Saving signature; keep this attempt',signed: 'Signed; checking submission',quarantined: 'Needs review; original transaction preserved',retired: 'Retired without mint signing',finalized: 'Created; reward lock verified' };

export default function SolRewardsLaunchForm({ wallet }) {
  const [options,setOptions] = useState(null),[error,setError] = useState(''),[stage,setStage] = useState(''),[busy,setBusy] = useState(false);
  const [readinessVersion,setReadinessVersion] = useState(0),[checking,setChecking] = useState(true),[readinessError,setReadinessError] = useState('');
  const [form,setForm] = useState({ name: '',symbol: '',description: '',firstBuy: '0' }),[file,setFile] = useState(null),[rows,setRows] = useState([]),[storageReady,setStorageReady] = useState(false),[historyReady,setHistoryReady] = useState(false);
  const walletRef = useRef(wallet),lock = useRef(false),alive = useRef(true); walletRef.current = wallet;
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; },[]);
  useEffect(() => {
    let active = true; setChecking(true); setReadinessError(''); setOptions(null); setError('');
    invokeSolLaunch({ action: 'options' }).then(value => { if (active) setOptions(value); })
      .catch(() => { if (active) setReadinessError('Launch service unavailable. Configuration and saved history are unchanged.'); })
      .finally(() => { if (active) setChecking(false); });
    return () => { active = false; };
  },[readinessVersion]);
  useEffect(() => {
    let active = true; setHistoryReady(false);
    try {
      const local = wallet.address ? readSolLaunches(wallet.address) : []; setRows(local); setStorageReady(true);
      if (wallet.address) invokeSolLaunch({ action: 'history',walletAddress: wallet.address }).then(data => {
        if (!active) return;
        if (data.historyVerified === false) return;
        for (const remote of data.attempts || []) if (!isCleared(remote)) saveSolLaunch({ ...local.find(row => row.requestId === remote.requestId),...remote });
        setRows(readSolLaunches(wallet.address)); setHistoryReady(true);
      }).catch(() => { if (active) setError('Saved server history is unavailable. Check the original attempt before creating another coin.'); });
      else setHistoryReady(true);
    }
    catch (reason) { setRows([]); setStorageReady(false); setError(reason.message); }
    return () => { active = false; };
  },[wallet.address,readinessVersion]);
  const persist = row => { saveSolLaunch(row); if (alive.current && walletRef.current.address === row.walletAddress) setRows(readSolLaunches(row.walletAddress)); };
  const client = createSolLaunchClient({ invoke: invokeSolLaunch,wallet: () => walletRef.current,loadSdk: loadSolLaunchSdk,connection: reviewConnection,persist,progress: value => alive.current && setStage(value) });
  async function run(task) {
    if (lock.current) return; lock.current = true; setBusy(true); setError('');
    try {
      const execute = async lease => { if (!lease) throw new Error('Another tab is handling this wallet’s launch.'); await task(); };
      if (navigator.locks && wallet.address) await navigator.locks.request(`bullpad:sol-launch:${wallet.address}`,{ ifAvailable: true },execute);
      else await execute(true);
      const latest = await invokeSolLaunch({ action: 'options' }); if (alive.current) setOptions(latest);
    } catch (reason) { if (alive.current) { const code = reason.response?.data?.code || reason.message; setError(messages[code] || code || 'Launch unavailable. Check the saved attempt.'); } }
    finally { lock.current = false; if (alive.current) { setBusy(false); setStage(''); } }
  }
  async function launch(event) {
    event.preventDefault();
    return run(async () => {
      if (!storageReady || !historyReady) throw new Error('Restore and check saved launch history before continuing.');
      if (!options?.launchEnabled || !wallet.address || wallet.network !== 'mainnet-beta') throw new Error('Connect Phantom on Mainnet after the launch service is enabled.');
      const name = form.name.trim(),symbol = form.symbol.trim(),description = form.description.trim(),firstBuyLamports = solLamports(form.firstBuy);
      if (!name || new TextEncoder().encode(name).length > 32 || !symbol || new TextEncoder().encode(symbol).length > 10 || description.length > 2000) throw new Error('Use a name up to 32 bytes, symbol up to 10 bytes and description up to 2,000 characters.');
      if (BigInt(firstBuyLamports) > BigInt(options.policyTemplate.maximumCycleSpendLamports)) throw new Error('Initial buy exceeds the configured spend limit.');
      setStage('Uploading image and metadata…');
      const metadataUri = await uploadSolMetadata({ name,symbol,description },file);
      if (walletRef.current.address !== wallet.address) throw new Error('Wallet changed. Reconnect the original wallet.');
      const row = { requestId: crypto.randomUUID(),walletAddress: wallet.address,phase: 'local',official: !options.officialReady,name,symbol,metadataUri,firstBuyLamports };
      persist(row); await client.run(row,options);
    });
  }
  async function continueSaved(row) {
    if (!row.metadataUri && ['local','reserved'].includes(row.phase)) {
      const name = form.name.trim(),symbol = form.symbol.trim(),description = form.description.trim();
      if (!name || new TextEncoder().encode(name).length > 32 || !symbol || new TextEncoder().encode(symbol).length > 10 || description.length > 2000) throw new Error('Fill in the coin details below, then continue this saved mint.');
      const firstBuyLamports = solLamports(form.firstBuy),metadataUri = await uploadSolMetadata({ name,symbol,description },file);
      row = { ...row,name,symbol,metadataUri,firstBuyLamports }; persist(row);
    }
    return client.run(row,options);
  }
  const [notice,setNotice] = useState('');
  const [observations,setObservations] = useState({});
  function inspect(row) {
    return run(async () => {
      setStage('Checking the saved signature on Solana…');
      const result = await invokeSolLaunch({ action:'inspectSignature',signature:row.signature });
      if (result.signature !== row.signature || !result.observation) throw new Error('Signature could not be verified. Keep the saved attempt.');
      setObservations(previous => ({ ...previous,[row.signature]:result.observation }));
    });
  }
  function clear(row) {
    if (!window.confirm(`Clear ${row.name || 'this saved launch'} from this device? Any matching unsigned reservation will be retired. Server history will be kept.`)) return;
    return run(async () => {
      setNotice('');
      await clearSolLaunch(row,() => walletRef.current.address);
      if (alive.current && walletRef.current.address === row.walletAddress) { setRows(readSolLaunches(row.walletAddress)); setNotice('Unsigned attempt cleared from this device. Server history was kept.'); }
    });
  }
  const pending = rows.filter(row => !['finalized','retired'].includes(row.phase));
  const blocked = busy || !storageReady || !historyReady || !options?.launchEnabled || !wallet.address || wallet.network !== 'mainnet-beta' || pending.length > 0 || Boolean(options?.officialMint && !options?.officialReady);
  return <section className="space-y-4 rounded-xl border border-border bg-card p-5" aria-label="SOL rewards launch">
    <h2 className="text-lg font-semibold">{options?.officialReady ? 'Create a coin' : 'Create the official coin first'}</h2>
    <p className="text-sm text-muted-foreground">Creation locks 10% of creator rewards to treasury and 90% to the worker. The worker allocates 15% of gross rewards to the official coin’s buy and burn, 74% to this coin’s buy and burn, and 1% to costs.</p>
    {!options?.officialReady && <p className="text-sm">The official coin receives both buy-and-burn allocations for its own rewards. Other coins unlock after its creation and reward lock are verified.</p>}
    <div role="status" className="space-y-2 rounded-lg border border-primary/25 bg-primary/5 p-4 text-sm">
      <p className="font-mono text-xs tracking-wider text-primary">BASE44 / {checking ? 'CHECKING LAUNCH READINESS' : readinessError ? 'UNAVAILABLE' : options?.launchEnabled ? 'READY' : 'LAUNCH PAUSED'}</p>
      {!options?.launchEnabled && <p>{readinessError || options?.reason || (checking ? 'Checking the launch safeguards before asking for wallet approval…' : 'New launches are paused. Saved attempts remain available for review.')}</p>}
      {options?.checks?.map(check => <p key={check.label} className="flex justify-between gap-3 border-t border-border pt-2"><span>{check.label}</span><span className={check.ok ? 'text-foreground' : 'text-primary'}>{check.ok ? 'Verified' : 'Not verified'}</span></p>)}
      <Button type="button" variant="outline" disabled={checking || busy} onClick={() => setReadinessVersion(value => value + 1)}>{checking ? 'Checking readiness…' : 'Refresh readiness'}</Button>
    </div>
    {options?.officialMint && <p className="break-all text-xs">Official mint: {options.officialMint}</p>}
    {options?.policyTemplate?.workerAddress && <dl className="space-y-2 text-xs">
      <div><dt>Treasury reward wallet — 10%</dt><dd className="break-all font-mono">{options.policyTemplate.treasuryAddress}</dd></div>
      <div><dt>Worker reward wallet — 90%</dt><dd className="break-all font-mono">{options.policyTemplate.workerAddress}</dd></div>
    </dl>}
    {stage && <p role="status">{stage}</p>}{error && <p role="alert" className="break-words text-sm text-destructive">{error}</p>}
    {notice && <p role="status" className="text-sm text-muted-foreground">{notice}</p>}
    {rows.map(row => <div key={row.requestId} className="space-y-2 border-t border-border pt-3 text-sm">
      <p>{row.name || 'Saved launch'}: {options?.hosted || !options ? 'Saved on this device' : phaseLabels[row.phase] || 'Check saved status'}</p>
      {options?.hosted && <div className="space-y-2">
        {row.signature && <Button type="button" variant="outline" disabled={busy} onClick={() => inspect(row)}>Check saved launch</Button>}
        <p className="text-xs text-muted-foreground" role="status">{observations[row.signature]} The original signing record and reward lock are unverified. Keep this attempt and don’t resubmit it.</p>
      </div>}
      {!options?.hosted && !row.metadataUri && row.phase === 'reserved' && <p>Fill in the coin details below, then continue this saved mint.</p>}
      {row.sourceMint && <p className="break-all text-xs">{row.sourceMint}</p>}
      {row.signature && <a className="text-primary underline" href={`https://solscan.io/tx/${row.signature}`} target="_blank" rel="noreferrer">View transaction</a>}
      {options && !options.hosted && !['retired','finalized'].includes(row.phase) && <div className="flex flex-wrap gap-2">
        <Button type="button" variant="outline" disabled={busy} onClick={() => run(() => client.check(row))}>Check saved launch</Button>
        <Button type="button" variant="outline" disabled={busy || !options.launchEnabled || !historyReady} onClick={() => run(() => continueSaved(row))}>Continue saved launch</Button>
      </div>}
      {options && !options.hosted && (canClear(row) ? <Button type="button" variant="outline" disabled={busy || !historyReady} onClick={() => clear(row)}>Clear saved attempt</Button> : <p className="text-xs text-muted-foreground">{row.phase === 'finalized' ? 'Finalized launch history is kept.' : 'This attempt is protected and cannot be cleared. Check its status for recovery.'}</p>)}
    </div>)}
    <form onSubmit={launch} className="space-y-3">
      <label className="block space-y-1 text-sm"><span>Coin name</span><Input value={form.name} onChange={e => setForm({ ...form,name: e.target.value })} disabled={busy} required /></label>
      <label className="block space-y-1 text-sm"><span>Symbol</span><Input value={form.symbol} onChange={e => setForm({ ...form,symbol: e.target.value })} disabled={busy} required /></label>
      <label className="block space-y-1 text-sm"><span>Description</span><Input value={form.description} onChange={e => setForm({ ...form,description: e.target.value })} disabled={busy} maxLength={2000} /></label>
      <label className="block space-y-1 text-sm"><span>Coin image</span><Input type="file" accept="image/png,image/jpeg,image/webp,image/gif" disabled={busy} onChange={e => setFile(e.target.files?.[0] || null)} required /></label>
      <label className="block space-y-1 text-sm"><span>Initial buy (SOL; 0 to create without buying)</span><Input inputMode="decimal" value={form.firstBuy} onChange={e => setForm({ ...form,firstBuy: e.target.value })} disabled={busy} required /></label>
      <p className="text-xs text-muted-foreground">Phantom pays creation fees and any initial buy. Review the official mint and both reward wallets before signing.</p>
      <Button type="submit" disabled={blocked}>{busy ? 'Working…' : checking ? 'Checking readiness…' : readinessError ? 'Launch unavailable' : !options?.launchEnabled ? 'Launch paused' : options?.officialReady ? 'Create coin with locked rewards' : 'Create official coin with locked rewards'}</Button>
    </form>
  </section>;
}
