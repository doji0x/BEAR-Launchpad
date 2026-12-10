import type { PublicKey, Transaction, VersionedTransaction } from '@solana/web3.js';

/** The injected Phantom methods used by this app. No provider is assumed present. */
interface PhantomProvider {
  isPhantom: boolean;
  isConnected?: boolean;
  publicKey: PublicKey | null;
  connect(options?: { onlyIfTrusted?: boolean }): Promise<{ publicKey: PublicKey }>;
  disconnect(): Promise<void>;
  on(event: string, listener: (publicKey?: PublicKey | null) => void): void;
  removeListener?(event: string, listener: (publicKey?: PublicKey | null) => void): void;
  signMessage(message: Uint8Array, display?: 'hex' | 'utf8'): Promise<{ signature: Uint8Array; publicKey: PublicKey }>;
  signTransaction<T extends Transaction | VersionedTransaction>(transaction: T): Promise<T>;
  signAndSendTransaction(transaction: Transaction | VersionedTransaction): Promise<{ signature: string }>;
}

declare global {
  interface Window {
    phantom?: { solana?: PhantomProvider };
  }
}
