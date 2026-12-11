export async function loadSolLaunchSdk() {
  const { Buffer } = await import('buffer');
  if (!globalThis.Buffer) globalThis.Buffer = Buffer;
  const [pump,web3,spl,{ default: BN }] = await Promise.all([import('@bullpad/pump-sdk'),import('@solana/web3.js'),import('@solana/spl-token'),import('bn.js')]);
  return { pump,web3,spl,BN };
}
