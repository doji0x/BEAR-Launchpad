import { PublicKey } from '@solana/web3.js';
import { pump } from './pump-adapter.js';
import { createProgramPins } from '../../../base44/shared/solRewards/chain/program-pins.js';
export const { LOCK_PROGRAM_IDS, bytesHash, programPinKeys, assertProgramSnapshot, assertSnapshot, verifyProgramPins } = createProgramPins({ PublicKey, pump });
