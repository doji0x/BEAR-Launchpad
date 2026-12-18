import React from 'react';
import { displaySol } from '@/lib/hostedRewards';

const labels = { collection: 'Claim creator rewards', official: 'Buy and burn official coin', child: 'Buy and burn source coin' };
export default function HostedRewardReceipts({ history, pending }) {
  return <section className="mt-6 space-y-3" aria-label="Reward transaction receipts">
    <h3 className="font-heading font-semibold">Recent transactions</h3>
    {pending && <p role="status" className="rounded-lg border border-primary/30 p-3 text-sm">{labels[pending.purpose]} — waiting for finality. <a href={`https://solscan.io/tx/${pending.signature}`} className="text-primary underline" target="_blank" rel="noreferrer">View saved transaction</a></p>}
    {!history.length && <p className="text-sm text-muted-foreground">Verified claim and burn receipts will appear here.</p>}
    {history.map(row => <div key={row.id} className="rounded-lg border border-border p-3 text-xs"><div className="flex flex-wrap justify-between gap-2"><p className="font-semibold">{labels[row.purpose]} · {row.outcome}</p><a href={`https://solscan.io/tx/${row.signature}`} target="_blank" rel="noreferrer" className="text-primary underline">Solscan receipt</a></div>
      <p className="mt-1 break-all">Source: {row.sourceMint}</p>
      {row.purpose === 'collection' ? <p className="mt-1">Received {displaySol(row.received)} SOL · Qualified {displaySol(row.qualified)} SOL</p> : <p className="mt-1">Spent {displaySol(row.spent)} SOL · Burned {row.burned} token base units</p>}
      <p className="mt-1 text-muted-foreground">Network fee {displaySol(row.fee)} SOL · {new Date(row.at).toLocaleString()}</p>
    </div>)}
  </section>;
}
