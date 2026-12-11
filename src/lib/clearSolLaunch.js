import { invokeSolLaunch, removeRetiredSolLaunch } from '@/lib/solRewardsBrowser';

export const canClear = row => ['local','reserved','prepared','retired'].includes(row.phase) && !row.signature && !row.outcome;
const marker = row => `bullpad:cleared-retired:${row.walletAddress}:${row.requestId}`;
export const isCleared = row => row.phase === 'retired' && canClear(row) && localStorage.getItem(marker(row)) === row.sourceMint;

export async function clearSolLaunch(row, currentWallet) {
  const verify = value => {
    if (currentWallet() !== row.walletAddress || value?.requestId !== row.requestId || value.walletAddress !== row.walletAddress || !value.sourceMint || (row.sourceMint && value.sourceMint !== row.sourceMint) || !canClear(value)) throw new Error('This attempt cannot be cleared. Check its saved status before continuing.');
  };
  if (!canClear(row)) throw new Error('This attempt must stay available for recovery.');
  const status = await invokeSolLaunch({ action: 'status', requestId: row.requestId });
  verify(status);
  const receipt = status.phase === 'retired' ? status : await invokeSolLaunch({ action: 'retire', requestId: row.requestId });
  if (currentWallet() !== row.walletAddress || receipt?.phase !== 'retired' || receipt.requestId !== row.requestId || receipt.sourceMint !== status.sourceMint || !canClear(receipt)) throw new Error('Retirement was not confirmed. The saved attempt was kept.');
  localStorage.setItem(marker(row), status.sourceMint);
  removeRetiredSolLaunch(row.walletAddress,row.requestId);
}