import React from 'react';
import { Link } from 'react-router-dom';
import { Image } from '@/components/ui/image';
import { SITE_LOGO, SITE_NAME } from '@/lib/siteBrand';

export default function BrandIdentity({ compact = false, header = false, className = '' }) {
  const logoSize = compact ? 'h-7 w-7 rounded-lg' : header ? 'h-8 w-8 rounded-lg' : 'h-10 w-10 rounded-xl';
  return <Link to="/" aria-label={`${SITE_NAME} home`} className={`inline-flex shrink-0 items-center ${header ? 'gap-2.5' : 'gap-2'} ${className}`}>
    <Image src={SITE_LOGO} alt="" className={`${logoSize} ring-1 ring-primary/30`} />
    <span className={`gold-text font-display font-semibold leading-none ${compact ? 'text-xs tracking-wider' : header ? 'tracking-[0.14em]' : 'tracking-wider'}`}>{SITE_NAME}</span>
  </Link>;
}