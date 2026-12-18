import React from 'react';
import { Button } from '@/components/ui/button';
import useHostedRewards from '@/hooks/useHostedRewards';
import HostedRewardSettings from './HostedRewardSettings';
import HostedRewardSources from './HostedRewardSources';
import HostedRewardReceipts from './HostedRewardReceipts';
import { displaySol, rewardMessages } from '@/lib/hostedRewards';

export default function HostedRewardsPanel() {
  const { query, control, run, refresh } = useHostedRewards(), data = query.data;
  const busy = control.isPending || run.isPending || query.isFetching || query.isError || data?.locked;
  return <section className="rounded-2xl border border-primary/30 bg-card p-5" aria-label="Base44 SOL rewards">
    <div className="flex flex-wrap items-center justify-between gap-3"><div><h2 className="font-heading text-xl font-semibold">Automated claim, buy and burn</h2><p className="mt-1 text-sm text-muted-foreground">10% treasury · 15% official coin burn · 74% source coin burn · 1% operations</p></div><Button variant="outline" disabled={query.isFetching} onClick={refresh}>Refresh rewards</Button></div>
    {query.isLoading && <p role="status" className="mt-4 text-sm">Loading reward status…</p>}
    {[query.error, control.error, run.error].filter(Boolean).map((error, i) => <p key={i} role="alert" className="mt-3 text-sm text-destructive">{error.message}</p>)}
    {data && <><p role="status" className="mt-4 text-sm">{data.configured ? data.enabled ? 'Enabled · five-minute workflow' : 'Paused' : 'Verify your existing coin and reward settings to connect automation.'}</p>
      {data.configured && <><dl className="mt-4 grid gap-3 text-xs sm:grid-cols-2"><div><dt>Worker — 90%</dt><dd className="break-all font-mono">{data.config.policy.workerAddress}</dd></div><div><dt>Treasury — 10%</dt><dd className="break-all font-mono">{data.config.policy.treasuryAddress}</dd></div><div><dt>Network fees paid</dt><dd>{displaySol(data.fees)} SOL</dd></div><div><dt>Last worker run</dt><dd>{data.lastRunAt ? new Date(data.lastRunAt).toLocaleString() : 'No run recorded yet'}</dd></div></dl>
        <div className="mt-4 flex flex-wrap gap-2"><Button disabled={control.isPending || (!data.enabled && busy)} onClick={() => control.mutate({ action: 'setEnabled', enabled: !data.enabled })}>{control.isPending ? 'Saving…' : data.enabled ? 'Pause automation' : 'Enable automation'}</Button><Button variant="outline" disabled={busy || (!data.enabled && !data.pending)} onClick={() => run.mutate()}>{run.isPending ? 'Processing saved cycle…' : data.enabled ? 'Run cycle now' : 'Check saved transaction'}</Button></div>
        <p className="mt-2 text-xs text-muted-foreground">Each purchase and its burn execute together. Pausing prevents new submissions; saved transactions can still finalize.</p>
        {data.lastOutcome && <p role="status" className="mt-2 text-sm">{data.lastOutcome}</p>}
        {data.lastError && <p role="alert" className="mt-3 text-sm text-destructive">{rewardMessages[data.lastError] || data.lastError}</p>}
        <HostedRewardSources sources={data.sources} officialMint={data.config.policy.officialMint} busy={busy} onRegister={control.mutateAsync} />
        <HostedRewardReceipts history={data.history} pending={data.pending} />
      </>}
      {!data.configured ? <HostedRewardSettings config={null} busy={busy} onSave={control.mutateAsync} /> : <details className="mt-6 border-t border-border pt-4"><summary className="cursor-pointer text-sm">Reward settings</summary>{data.enabled || data.pending ? <p className="mt-3 text-sm text-muted-foreground">Pause and settle the saved transaction to change limits.</p> : <HostedRewardSettings key={JSON.stringify(data.config)} config={data.config} busy={busy} onSave={control.mutateAsync} />}</details>}
    </>}
  </section>;
}
