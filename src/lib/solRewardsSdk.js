// Resolve only a locally installed review SDK. An empty match is valid in preview.
const modules = import.meta.glob('../../node_modules/@bullpad/pump-sdk/dist/esm/index.js');

export async function loadSolLaunchSdk() {
  const loadPump = Object.values(modules)[0];
  if (!loadPump) throw new Error('New SOL reward launches are unavailable because the transaction verification library is not installed.');
  const { Buffer } = await import('buffer');
  if (!globalThis.Buffer) globalThis.Buffer = Buffer;
  const [pump,web3,spl,{ default: BN }] = await Promise.all([loadPump(),import('@solana/web3.js'),import('@solana/spl-token'),import('bn.js')]);
  return { pump,web3,spl,BN };
}