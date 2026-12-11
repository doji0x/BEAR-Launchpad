import { base44 } from '@/api/base44Client';
import timeout from './atomicV1Timeout';

export const invokeSolLaunch = async body => (await timeout(base44.functions.invoke('solRewardsLaunch',body),70000,'Request timed out. Check the saved launch before retrying.')).data;
export { loadSolLaunchSdk } from './solRewardsSdk';
export const reviewConnection = sdk => new sdk.web3.Connection(import.meta.env.VITE_SOLANA_PUBLIC_RPC_URL || 'https://api.mainnet-beta.solana.com',{ commitment: 'finalized',disableRetryOnRateLimit: true });
const storageKey = wallet => `bullpad:sol-launches:v1:${wallet}`;
export function readSolLaunches(wallet) {
  try {
    const value = JSON.parse(localStorage.getItem(storageKey(wallet)) || '[]');
    if (!Array.isArray(value) || value.length > 100 || !value.every(row => row?.walletAddress === wallet && typeof row.requestId === 'string' && /^[a-f0-9-]{36}$/.test(row.requestId) && ['local','reserved','prepared','signing','signed','quarantined','retired','finalized'].includes(row.phase))) throw new Error('INVALID_HISTORY');
    return value;
  } catch { throw new Error('Saved launch history is unreadable. Restore it before creating another coin.'); }
}
export function removeRetiredSolLaunch(wallet,requestId) {
  const rows = readSolLaunches(wallet);
  localStorage.setItem(storageKey(wallet),JSON.stringify(rows.filter(item => item.requestId !== requestId)));
}
export function saveSolLaunch(row) {
  localStorage.setItem(storageKey(row.walletAddress),JSON.stringify([row,...readSolLaunches(row.walletAddress).filter(item => item.requestId !== row.requestId)].slice(0,100)));
  return row;
}
export async function uploadSolMetadata({ name,symbol,description },file) {
  if (!file || !['image/png','image/jpeg','image/webp','image/gif'].includes(file.type) || !file.size || file.size > 5*1024*1024) throw new Error('Choose a PNG, JPG, WebP or GIF image up to 5 MB.');
  const upload = file => timeout(base44.integrations.Core.UploadPublicFile({ file }),60000,'Upload timed out. No transaction was signed.');
  const image = (await upload(file)).file_url;
  const metadataUri = (await upload(new File([JSON.stringify({ name,symbol,description,image,showName: true })],'coin.json',{ type: 'application/json' }))).file_url;
  if (typeof metadataUri !== 'string' || new TextEncoder().encode(metadataUri).length > 200 || !metadataUri.startsWith('https://')) throw new Error('Metadata needs an HTTPS URL of at most 200 bytes.');
  return metadataUri;
}