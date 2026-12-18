import { PublicKey, ComputeBudgetProgram, SystemProgram } from '@solana/web3.js';
import { NATIVE_MINT, TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync } from '@solana/spl-token';
import { pump } from './pump-adapter.js';
import { createFundingProof } from '../../../base44/shared/solRewards/chain/funding-proof.js';
export const { assessCollectionFunding } = createFundingProof({ PublicKey, ComputeBudgetProgram, SystemProgram, NATIVE_MINT, TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync, pump });
