import React, { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { displaySol, inputLamports } from '@/lib/hostedRewards';

const fields = [['operatingFloorLamports', 'Operating reserve (SOL)', '0.03'], ['maximumCycleSpendLamports', 'Maximum per purchase (SOL)', '0.01'],
  ['maximumDailySpendLamports', 'Maximum per day, all coins (SOL)', '0.1'], ['maximumPriorityFeeLamports', 'Maximum priority fee (SOL)', '0.000005'],
  ['minimumCollectionLamports', 'Minimum rewards to claim (SOL)', '0.01'], ['minimumPurchaseLamports', 'Minimum purchase (SOL)', '0.001']];
export default function HostedRewardSettings({ config, busy, onSave }) {
  const [values, setValues] = useState(() => ({ officialMint: config?.policy?.officialMint || '', lookupAddresses: config?.lookupAddresses?.join(', ') || '',
    maximumSlippageBps: String(config?.policy?.maximumSlippageBps || 100), maximumPriceImpactBps: String(config?.policy?.maximumPriceImpactBps || 300),
    ...Object.fromEntries(fields.map(([name, , fallback]) => [name, config ? displaySol(config.policy[name] || config[name]) : fallback])) }));
  const [error, setError] = useState('');
  const change = (name, value) => setValues(previous => ({ ...previous, [name]: value }));
  async function submit(event) {
    event.preventDefault(); setError('');
    try {
      const settings = { officialMint: values.officialMint.trim(), lookupAddresses: values.lookupAddresses.split(/[\s,]+/).filter(Boolean),
        maximumSlippageBps: Number(values.maximumSlippageBps), maximumPriceImpactBps: Number(values.maximumPriceImpactBps),
        ...Object.fromEntries(fields.map(([name]) => [name, inputLamports(values[name])])) };
      await onSave({ action: 'configure', settings });
    } catch (reason) { setError(reason.message); }
  }
  return <form onSubmit={submit} className="mt-4 space-y-4">
    <p className="text-sm text-muted-foreground">Verify the existing official coin and review spending limits. The worker uses the wallet already stored in Base44.</p>
    <label className="block space-y-1 text-sm">Official BULL mint<Input required value={values.officialMint} onChange={e => change('officialMint', e.target.value)} disabled={busy || Boolean(config)} /></label>
    <div className="grid gap-4 sm:grid-cols-2">{fields.map(([name, label]) => <label key={name} className="block space-y-1 text-sm">{label}<Input required inputMode="decimal" value={values[name]} onChange={e => change(name, e.target.value)} disabled={busy} /></label>)}</div>
    <div className="grid gap-4 sm:grid-cols-2">{[['maximumSlippageBps', 'Slippage limit (100 = 1%)'], ['maximumPriceImpactBps', 'Price impact limit (100 = 1%)']].map(([name, label]) => <label key={name} className="block space-y-1 text-sm">{label}<Input required type="number" min="1" max="9999" value={values[name]} onChange={e => change(name, e.target.value)} disabled={busy} /></label>)}</div>
    <label className="block space-y-1 text-sm">Frozen lookup tables (optional; separate with commas)<Input value={values.lookupAddresses} onChange={e => change('lookupAddresses', e.target.value)} disabled={busy} /></label>
    <p className="text-xs text-muted-foreground">Saving verifies the locked recipients and current Pump programs. Automation remains paused until you enable it.</p>
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    <Button type="submit" disabled={busy}>{busy ? 'Verifying…' : 'Verify and save settings'}</Button>
  </form>;
}
