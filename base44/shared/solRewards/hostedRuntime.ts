import * as web3 from 'npm:@solana/web3.js@1.99.0';
import * as spl from 'npm:@solana/spl-token@0.4.15';
import * as pump from 'npm:@pump-fun/pump-sdk@4.1.0';
import * as pumpSwap from 'npm:@pump-fun/pump-swap-sdk@2.1.0';
import BN from 'npm:bn.js@5.2.5';
import bs58 from 'npm:bs58@6.0.0';
import { parseWallet } from '../mintWallet.ts';
import { createHostedChain } from './hostedChain.js';

export function hostedRuntime(readSecret) {
  const rpc = readSecret('SOLANA_RPC_URL');
  if (!rpc) throw Object.assign(new Error('SOLANA_RPC_REQUIRED'), { code: 'SOLANA_RPC_REQUIRED' });
  let bytes;
  try {
    bytes = parseWallet(readSecret('WORKER_WALLET'), 'WORKER_WALLET');
    const wallet = web3.Keypair.fromSecretKey(bytes);
    const connection = new web3.Connection(rpc, { commitment: 'finalized', disableRetryOnRateLimit: true,
      fetch: (url, options) => fetch(url, { ...options, signal: AbortSignal.timeout(20000) }) });
    // web3 retains this input buffer; its secretKey getter returns a copy.
    return { workerAddress: wallet.publicKey.toBase58(), chain: createHostedChain({ web3, spl, pump, pumpSwap, BN, bs58, connection, wallet }),
      dispose: () => bytes.fill(0) };
  } catch (error) { bytes?.fill(0); throw error; }
}
