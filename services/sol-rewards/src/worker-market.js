import BN from 'bn.js';
import { PublicKey, SystemProgram } from '@solana/web3.js';
import * as spl from '@solana/spl-token';
import { pump, pumpSwap } from './pump-adapter.js';
import { decodeCurveAccount, decodeGlobalAccount, decodePoolAccount } from './protocol-layouts.js';
import { assertProgramSnapshot, assertSnapshot, programPinKeys } from './program-pins.js';
import { createWorkerMarket } from '../../../base44/shared/solRewards/chain/worker-market.js';
export const { readWorkerMarket, quoteWorkerPurchase, workerPurchaseInstructions } = createWorkerMarket({ BN, PublicKey, SystemProgram, spl, pump, pumpSwap, decodeCurveAccount, decodeGlobalAccount, decodePoolAccount, assertProgramSnapshot, assertSnapshot, programPinKeys });
