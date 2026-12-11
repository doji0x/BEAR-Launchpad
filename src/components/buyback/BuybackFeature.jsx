import React from 'react';
import { Link } from 'react-router-dom';
import { ArrowUpRight } from 'lucide-react';
import { Image } from '@/components/ui/image';
import { SITE_LOGO, SITE_NAME } from '@/lib/siteBrand';

export default function BuybackFeature() {
  return <section className="mt-6 rounded-3xl border border-primary/30 bg-card p-6 text-left sm:p-8" aria-labelledby="burn-buyback-heading">
    <div className="flex items-center gap-3"><Image src={SITE_LOGO} alt="" className="h-12 w-12 rounded-xl" /><p className="font-mono text-[10px] uppercase tracking-widest text-primary">{SITE_NAME} buyback program</p></div>
    <h2 id="burn-buyback-heading" className="mt-5 font-display text-3xl font-bold tracking-tight"><span className="gold-text">89%</span> for buybacks & burns.</h2>
    <p className="mt-3 text-sm leading-6 text-muted-foreground">The new launch model allocates creator rewards to 74% launched-coin buy and burn, 15% official-coin buy and burn, 10% treasury, and 1% transaction costs. Both purchased tokens are burned to reduce their supply.</p>
    <p className="mt-3 text-xs leading-5 text-muted-foreground">All new coins pair with SOL on pump.fun. New launches are currently paused. Historical coins retain their original reward policy. Buybacks and burns do not guarantee price growth or a coin’s survival.</p>
    <Link to="/admin/buybacks" className="mt-5 inline-flex items-center gap-1 text-sm text-primary hover:underline">Buyback dashboard <span className="text-xs text-muted-foreground">· Admin</span><ArrowUpRight size={15} /></Link>
  </section>;
}
