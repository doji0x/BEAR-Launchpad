import React, { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { displaySol, rewardMessages } from '@/lib/hostedRewards';

const amounts = source => [['Worker received', source.received], ['Official buy budget', source.available.official], ['Coin buy budget', source.available.child], ['Held for review', source.held]];
function SourceName({ source, officialMint }) {
  return <><a href={`https://solscan.io/token/${source.mint}`} target="_blank" rel="noreferrer" className="break-all font-mono text-primary underline">{source.mint}</a>{source.mint === officialMint && <p className="mt-1">Official coin</p>}{source.lastError && <p role="alert" className="mt-1 text-destructive">{rewardMessages[source.lastError] || source.lastError}</p>}</>;
}
export default function HostedRewardSources({ sources, officialMint, busy, onRegister }) {
  const [mint, setMint] = useState(''), [error, setError] = useState('');
  async function register(event) {
    event.preventDefault(); setError('');
    try { await onRegister({ action: 'register', sourceMint: mint.trim() }); setMint(''); }
    catch (reason) { setError(reason.message); }
  }
  return <section className="mt-6 space-y-4" aria-label="Coins enrolled in rewards">
    <h3 className="font-heading font-semibold">Coins in automation</h3>
    <form onSubmit={register} className="flex flex-col gap-2 sm:flex-row"><Input aria-label="Coin mint to enroll" required value={mint} onChange={e => setMint(e.target.value)} disabled={busy} placeholder="BULL mint address" /><Button type="submit" disabled={busy || !mint.trim()}>Verify and add coin</Button></form>
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    <ul className="space-y-3 sm:hidden">{sources.map(source => <li key={source.mint} className="rounded-lg border border-border p-3 text-xs"><SourceName source={source} officialMint={officialMint} /><dl className="mt-4 grid grid-cols-2 gap-4">{amounts(source).map(([label, amount]) => <div key={label} className="min-w-0"><dt className="text-muted-foreground">{label}</dt><dd className="mt-1 break-all font-mono">{displaySol(amount)} SOL</dd></div>)}</dl></li>)}</ul>
    <div className="hidden overflow-x-auto sm:block"><table className="w-full text-left text-xs"><thead><tr className="border-b border-border"><th className="p-2">Coin</th><th className="p-2">Worker received</th><th className="p-2">Official buy budget</th><th className="p-2">Coin buy budget</th><th className="p-2">Held for review</th></tr></thead>
      <tbody>{sources.map(source => <tr key={source.mint} className="border-b border-border align-top"><td className="max-w-64 p-2"><SourceName source={source} officialMint={officialMint} /></td>{amounts(source).map(([label, amount]) => <td key={label} className="whitespace-nowrap p-2">{displaySol(amount)} SOL</td>)}</tr>)}</tbody>
    </table></div><p className="text-xs text-muted-foreground">Only verified creator fees fund purchases. Unverified vault funds stay held. Wallet deposits fund operating costs without increasing buy budgets.</p>
  </section>;
}
