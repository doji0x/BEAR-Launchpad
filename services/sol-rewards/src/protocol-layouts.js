import BN from 'bn.js';
import { PublicKey } from '@solana/web3.js';
import { pump, pumpSwap } from './pump-adapter.js';
import { createProtocolLayouts } from '../../../base44/shared/solRewards/chain/protocol-layouts.js';
export const { ACCOUNT_LAYOUTS, decodePoolAccount, decodeCurveAccount, decodeGlobalAccount } = createProtocolLayouts({ BN, PublicKey, pump, pumpSwap });
