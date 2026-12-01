import React from 'react';
import BrandIdentity from '@/components/BrandIdentity';
import MobileMenuSheet from '@/components/nav/MobileMenuSheet';

export default function SocialHeader() {
  return <header className="sticky top-0 z-40 border-b border-border/60 bg-background/85 backdrop-blur-xl">
    <div className="mx-auto flex h-14 max-w-2xl items-center justify-between px-4">
      <BrandIdentity header />
      <MobileMenuSheet showLabel={false} triggerClassName="flex h-9 w-9 items-center justify-center rounded-lg border border-border bg-card text-foreground transition hover:border-primary/50 hover:text-primary" />
    </div>
  </header>;
}