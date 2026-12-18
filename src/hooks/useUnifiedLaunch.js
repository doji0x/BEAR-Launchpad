import { useEffect, useRef, useState } from 'react';
import { usePhantomWallet } from '@/contexts/PhantomWalletContext';
import { initialLaunchInput, invokeLaunch, readLaunches, persistLaunch } from '@/lib/unifiedLaunch';
import { checkLaunch } from '@/lib/launchExecution';

export default function useUnifiedLaunch(enabled = true) {
  const wallet = usePhantomWallet(), lock = useRef(false), alive = useRef(true), addressRef = useRef(wallet.address);
  addressRef.current = wallet.address;
  const [input, setInput] = useState(initialLaunchInput), [file, setFile] = useState(null), [attempts, setAttempts] = useState([]);
  const [settings, setSettings] = useState({ pairs: [], reason: '' }), [optionsLoading, setOptionsLoading] = useState(true), [historyLoading, setHistoryLoading] = useState(false);
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [stage, setStage] = useState(''), [preflight] = useState(null), [result, setResult] = useState(null), [recovery, setRecovery] = useState(null);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const persist = row => {
    persistLaunch(row);
    if (alive.current && addressRef.current === row.walletAddress) {
      setAttempts(current => row.status === 'confirmed' ? current.filter(item => item.requestId !== row.requestId) : [row, ...current.filter(item => item.requestId !== row.requestId)]);
      if (row.status !== 'draft' && (row.signature || row.status === 'confirmed')) setResult(row);
    }
    return row;
  };
  useEffect(() => {
    if (!enabled) return;
    let active = true;
    invokeLaunch({ action: 'options' }).then(data => {
      if (!active) return;
      setSettings(data);
      setInput(current => ({ ...current, quoteMint: data.pairs?.some(pair => pair.mint === current.quoteMint) ? current.quoteMint : data.pairs?.[0]?.mint || '' }));
    }).catch(reason => active && setError(reason.response?.data?.error || reason.message)).finally(() => active && setOptionsLoading(false));
    return () => { active = false; };
  }, [enabled]);
  useEffect(() => {
    let active = true; setAttempts([]); setResult(null); setRecovery(null);
    if (!enabled || !wallet.address) { setHistoryLoading(false); return; }
    setHistoryLoading(true);
    const load = async () => {
      const local = readLaunches(wallet.address);
      if (active) { setAttempts(local.filter(row => row.status !== 'confirmed')); setResult(local.find(row => row.status === 'confirmed') || null); }
      const data = await invokeLaunch({ action: 'resume', walletAddress: wallet.address });
      const remote = data.attempts || [];
      const merged = remote.map(row => { const cached = local.find(item => item.requestId === row.requestId); return { ...cached, ...row, signature: row.signature || cached?.signature || '' }; });
      if (active) setAttempts([...merged, ...local.filter(row => row.status !== 'confirmed' && !remote.some(item => item.requestId === row.requestId))]);
    };
    load().catch(reason => active && setError(reason.response?.data?.error || reason.message)).finally(() => active && setHistoryLoading(false));
    return () => { active = false; };
  }, [enabled, wallet.address]);
  const guarded = async (task, requireMainnet = true) => {
    if (lock.current) return;
    lock.current = true; setBusy(true); setError('');
    const owner = wallet.address;
    const run = async () => { if (requireMainnet && wallet.network !== 'mainnet-beta') throw new Error('Switch to Mainnet to continue.'); await task(); };
    try {
      if (navigator.locks && owner) await navigator.locks.request(`curated:launch:${owner}`, { ifAvailable: true }, async lease => { if (!lease) throw new Error('Another tab is handling this wallet’s launch. Return to that tab.'); await run(); });
      else await run();
    } catch (reason) { if (alive.current && addressRef.current === owner) setError(reason.response?.data?.error || reason.message || 'Unable to complete this launch.'); }
    finally { lock.current = false; if (alive.current) { setBusy(false); setStage(''); } }
  };
  // This legacy hook can reconcile saved launches but cannot request signatures.
  const paused = () => { throw new Error(settings.reason || 'New launches are paused. Saved launch status remains available.'); };
  const check = saved => guarded(async () => { setStage('Checking this coin on-chain…'); await checkLaunch(saved, persist); });
  const resume = saved => guarded(async () => {
    if (wallet.address !== saved.walletAddress) throw new Error('Connect the original launch wallet.');
    setStage('Checking the saved launch…');
    const checked = await checkLaunch(saved, persist);
    if (checked.status !== 'confirmed') paused();
  });
  const launch = event => { event.preventDefault(); return guarded(async () => paused()); };
  const remove = () => guarded(async () => { throw new Error('Saved-launch deletion is retired. Historical status remains available.'); }, false);
  const rewards = () => guarded(async () => { throw new Error('Legacy reward changes are retired. New coins must lock rewards during creation.'); });
  const cancelRecovery = () => { setRecovery(null); setInput(initialLaunchInput); };
  return { wallet, input, setInput, file, setFile, settings, busy, loading: optionsLoading || historyLoading, error, stage, preflight, result, attempts, recovery, launch, check, resume, remove, rewards, cancelRecovery };
}