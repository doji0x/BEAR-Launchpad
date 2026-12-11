import BN from 'bn.js';
import { PublicKey } from '@solana/web3.js';
import { NATIVE_MINT } from '@solana/spl-token';
import { atomic,requireValue } from '../../../base44/shared/solRewards/primitives.js';
import { pump } from './pump-adapter.js';
import { decodeGlobalAccount } from './protocol-layouts.js';
import { assertProgramSnapshot,assertSnapshot,programPinKeys } from './program-pins.js';
import { MAINNET_GENESIS } from './launch.js';

export function createLaunchQuote({ connection,programPins }) {
  const pins = structuredClone(programPins);
  return async ({ quoteLamports,policy }) => {
    atomic(quoteLamports,{ positive: true });
    requireValue(BigInt(quoteLamports) <= BigInt(policy.maximumCycleSpendLamports),'FIRST_BUY_CAP_EXCEEDED');
    requireValue(await connection.getGenesisHash() === MAINNET_GENESIS,'WRONG_CLUSTER');
    const snapshot = await connection.getMultipleAccountsInfoAndContext([pump.GLOBAL_PDA,pump.PUMP_FEE_CONFIG_PDA,...programPinKeys(pins)],{ commitment: 'finalized' });
    assertSnapshot(snapshot,0,8,'STALE_MARKET'); await assertProgramSnapshot(pins,snapshot.value.slice(2));
    const global = decodeGlobalAccount(snapshot.value[0]),feeInfo = snapshot.value[1];
    const discriminator = pump.getPumpFeeProgram(null).idl.accounts.find(account => account.name === 'feeConfig').discriminator;
    requireValue(feeInfo?.owner.equals(pump.PUMP_FEE_PROGRAM_ID) && feeInfo.executable === false && [2512,4073,4097].includes(feeInfo.data.length) && feeInfo.data.subarray(0,8).equals(Buffer.from(discriminator)),'FIRST_BUY_UNAVAILABLE');
    // The pinned quote SDK predates block-zero tax. A changed tax must receive a
    // reviewed quote implementation, not silently reduce the user's purchase.
    requireValue(global.block0TaxBps.isZero(),'FIRST_BUY_UNAVAILABLE');
    const feeConfig = pump.PUMP_SDK.decodeFeeConfig(feeInfo);
    const quoted = pump.getBuyTokenAmountFromSolAmount({ global,feeConfig,mintSupply: null,bondingCurve: null,
      amount: new BN(quoteLamports),quoteMint: NATIVE_MINT });
    const minimumTokens = BigInt(quoted.toString()) * BigInt(10000-policy.maximumSlippageBps) / 10000n;
    requireValue(minimumTokens > 0n,'FIRST_BUY_UNAVAILABLE');
    const feeRecipient = [global.feeRecipient,...global.feeRecipients].find(key => !key.equals(PublicKey.default));
    const buybackFeeRecipient = global.buybackFeeRecipients.find(key => !key.equals(PublicKey.default));
    requireValue(feeRecipient && buybackFeeRecipient,'FIRST_BUY_UNAVAILABLE');
    return { quoteLamports,minimumTokens: minimumTokens.toString(),feeRecipient: feeRecipient.toBase58(),buybackFeeRecipient: buybackFeeRecipient.toBase58() };
  };
}
