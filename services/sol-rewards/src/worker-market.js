import BN from 'bn.js';
import { PublicKey,SystemProgram } from '@solana/web3.js';
import * as spl from '@solana/spl-token';
import { atomic,canonicalJson,requireValue,sha256 } from '../../../base44/shared/solRewards/primitives.js';
import { pump,pumpSwap } from './pump-adapter.js';
import { decodeCurveAccount,decodeGlobalAccount,decodePoolAccount } from './protocol-layouts.js';
import { assertProgramSnapshot,assertSnapshot,programPinKeys } from './program-pins.js';
const key=s=>new PublicKey(s),bn=s=>new BN(s.toString()),min=(a,b)=>a<b?a:b;
const native=spl.NATIVE_MINT,token=spl.TOKEN_PROGRAM_ID;
const allowedMintExtensions=new Set([spl.ExtensionType.MetadataPointer,spl.ExtensionType.TokenMetadata]);

function account(info,owner,lengths,discriminator) {
  requireValue(info?.owner.equals(owner)&&info.executable===false&&lengths.includes(info.data.length)&&info.data.subarray(0,8).equals(Buffer.from(discriminator)),'UNSUPPORTED_MARKET_ACCOUNT');return info;
}
function mintAccount(address,info) {
  requireValue(info&&!info.executable&&[token,spl.TOKEN_2022_PROGRAM_ID].some(p=>p.equals(info.owner)),'UNSUPPORTED_BURN_MINT');
  const state=spl.unpackMint(address,info,info.owner);
  requireValue(state.isInitialized&&state.mintAuthority===null&&state.freezeAuthority===null&&state.supply>0n&&state.decimals<=9&&spl.getExtensionTypes(state.tlvData).every(t=>allowedMintExtensions.has(t)),'UNSUPPORTED_BURN_MINT');
  return state;
}
function tokenAccount(address,info,mint,owner,program) {
  const state=spl.unpackAccount(address,info,program);
  requireValue(state.mint.equals(mint)&&state.owner.equals(owner)&&state.isInitialized&&!state.isFrozen&&state.delegate===null&&state.closeAuthority===null&&
    spl.getExtensionTypes(state.tlvData).every(t=>t===spl.ExtensionType.ImmutableOwner),'UNSUPPORTED_TOKEN_ACCOUNT');return state;
}
export async function readWorkerMarket(connection,{targetMint,workerAddress,programPins,minimumSlot}) {
  const mint=key(targetMint),worker=key(workerAddress),curveKey=pump.bondingCurvePda(mint),poolKey=pump.canonicalPumpPoolPdaWithQuote(mint,native);
  const probe=await connection.getMultipleAccountsInfoAndContext([mint,curveKey,poolKey],{commitment:'finalized',minContextSlot:minimumSlot});
  assertSnapshot(probe,minimumSlot,3,'STALE_MARKET');mintAccount(mint,probe.value[0]);const program=probe.value[0].owner;
  const baseAta=spl.getAssociatedTokenAddressSync(mint,worker,false,program),quoteAta=spl.getAssociatedTokenAddressSync(native,worker,false,token);
  const poolBase=spl.getAssociatedTokenAddressSync(mint,poolKey,true,program),poolQuote=spl.getAssociatedTokenAddressSync(native,poolKey,true,token);
  const keys=[mint,curveKey,poolKey,pump.GLOBAL_PDA,pump.PUMP_FEE_CONFIG_PDA,pumpSwap.GLOBAL_CONFIG_PDA,pumpSwap.PUMP_AMM_FEE_CONFIG_PDA,baseAta,quoteAta,poolBase,poolQuote,...programPinKeys(programPins)];
  const snapshot=await connection.getMultipleAccountsInfoAndContext(keys,{commitment:'finalized',minContextSlot:probe.context.slot});
  assertSnapshot(snapshot,probe.context.slot,keys.length,'STALE_MARKET');await assertProgramSnapshot(programPins,snapshot.value.slice(11));
  const [mintInfo,curveInfo,poolInfo,globalInfo,feeInfo,ammGlobalInfo,ammFeeInfo,baseInfo,quoteInfo,poolBaseInfo,poolQuoteInfo]=snapshot.value;
  requireValue(mintInfo?.owner.equals(program),'UNSUPPORTED_BURN_MINT');const mintState=mintAccount(mint,mintInfo),curve=decodeCurveAccount(curveInfo);
  requireValue(!curve.isMayhemMode&&!curve.isCashbackCoin&&!curve.isHolderReward&&[native,PublicKey.default].some(p=>curve.quoteMint.equals(p))&&
    (curve.createdAtSlot.isZero()||BigInt(snapshot.context.slot)>BigInt(curve.createdAtSlot.toString())),'UNSUPPORTED_MARKET_MODE');
  const pool=poolInfo?decodePoolAccount(poolInfo):null;
  requireValue(pool?curve.complete&&pool.baseMint.equals(mint)&&pool.quoteMint.equals(native)&&!pool.isMayhemMode&&!pool.isCashbackCoin&&!pool.isHolderReward&&
    pool.poolBaseTokenAccount.equals(poolBase)&&pool.poolQuoteTokenAccount.equals(poolQuote)&&pool.creator.equals(pump.pumpPoolAuthorityPda(mint)):!curve.complete,'MIGRATION_IN_PROGRESS');
  if(baseInfo)tokenAccount(baseAta,baseInfo,mint,worker,program);
  // The temporary WSOL ATA is created non-idempotently and closed atomically.
  // An unsolicited existing ATA cannot supply another source's principal.
  if(pool)requireValue(quoteInfo===null,'WORKER_WSOL_ACCOUNT_OCCUPIED');
  let global,feeConfig,baseReserve,quoteReserve;
  const feeProgram=pump.getPumpFeeProgram(null),feeDiscriminator=feeProgram.idl.accounts.find(a=>a.name==='feeConfig').discriminator;
  if(pool){
    const amm=pump.getPumpAmmProgram(null),discriminator=amm.idl.accounts.find(a=>a.name==='globalConfig').discriminator;
    global=pumpSwap.PUMP_AMM_SDK.decodeGlobalConfig(account(ammGlobalInfo,pump.PUMP_AMM_PROGRAM_ID,[907,940,949],discriminator));
    requireValue((global.disableFlags&8)===0,'MARKET_BUY_DISABLED');
    feeConfig=pumpSwap.PUMP_AMM_SDK.decodeFeeConfig(account(ammFeeInfo,pump.PUMP_FEE_PROGRAM_ID,[2512,4073,4097],feeDiscriminator));
    const base=tokenAccount(poolBase,poolBaseInfo,mint,poolKey,program),quote=tokenAccount(poolQuote,poolQuoteInfo,native,poolKey,token);
    baseReserve=base.amount;quoteReserve=quote.amount-BigInt(pool.protocolFees.toString())-BigInt(pool.creatorFees.toString());
  }else{
    global=decodeGlobalAccount(globalInfo);feeConfig=pump.PUMP_SDK.decodeFeeConfig(account(feeInfo,pump.PUMP_FEE_PROGRAM_ID,[2512,4073,4097],feeDiscriminator));
    baseReserve=BigInt(curve.virtualTokenReserves.toString());quoteReserve=BigInt(curve.virtualQuoteReserves.toString());
  }
  requireValue(baseReserve>0n&&quoteReserve>0n,'INSUFFICIENT_MARKET_LIQUIDITY');
  const buyback=global.buybackFeeRecipients.find(p=>!p.equals(PublicKey.default));requireValue(buyback,'PROTOCOL_FEE_RECIPIENT_REQUIRED');
  const feeRecipient=pool?null:global.feeRecipient;requireValue(pool||feeRecipient&&!feeRecipient.equals(PublicKey.default),'PROTOCOL_FEE_RECIPIENT_REQUIRED');
  if(pool){
    const buybackAta=spl.getAssociatedTokenAddressSync(native,buyback,true,token),read=await connection.getAccountInfoAndContext(buybackAta,{commitment:'finalized',minContextSlot:snapshot.context.slot});
    requireValue(read.context?.slot>=snapshot.context.slot&&read.value,'PROTOCOL_FEE_ACCOUNT_REQUIRED');tokenAccount(buybackAta,read.value,native,buyback,token);
  }
  const evidence=await Promise.all(snapshot.value.map(async(info,i)=>({address:keys[i].toBase58(),owner:info?.owner.toBase58()??null,dataHash:info?await sha256(info.data.toString('base64')):null})));
  return {mint,worker,program,mintState,curve,pool,poolKey,baseAta,quoteAta,baseInfo,global,feeConfig,baseReserve,quoteReserve,buyback,feeRecipient,
    slot:snapshot.context.slot,stateHash:await sha256(canonicalJson(evidence))};
}
const curveArgs=m=>({global:m.global,feeConfig:m.feeConfig,mintSupply:bn(m.mintState.supply),bondingCurve:m.curve,quoteMint:native});
const poolArgs=m=>({baseReserve:bn(m.baseReserve),quoteReserve:bn(m.quoteReserve),virtualQuoteReserves:m.pool.virtualQuoteReserves,
  globalConfig:m.global,baseMintAccount:m.mintState,baseMint:m.mint,coinCreator:m.pool.coinCreator,creator:m.pool.creator,feeConfig:m.feeConfig,quoteMint:native,isMayhemMode:false,creatorFeeBps:m.pool.creatorFeeBps,slippage:0});
export function quoteWorkerPurchase(m,policy,principalLamports,fixedTokens) {
  const principal=atomic(principalLamports,{positive:true}),spendable=principal*10000n/(10000n+BigInt(policy.maximumSlippageBps));
  let units=fixedTokens?atomic(fixedTokens,{positive:true}):BigInt((m.pool?pumpSwap.buyQuoteInput({...poolArgs(m),quote:bn(spendable)}).base: pump.getBuyTokenAmountFromSolAmount({...curveArgs(m),amount:bn(spendable)})).toString());
  requireValue(units>0n&&units<m.baseReserve&&(!m.pool?units<=BigInt(m.curve.realTokenReserves.toString()):true),'INSUFFICIENT_MARKET_LIQUIDITY');
  const cost=BigInt((m.pool?pumpSwap.buyBaseInput({...poolArgs(m),base:bn(units)}).uiQuote:pump.getBuySolAmountFromTokenAmount({...curveArgs(m),amount:bn(units)})).toString());
  const effectiveQuote=m.quoteReserve+(m.pool?BigInt(m.pool.virtualQuoteReserves.toString()):0n);
  requireValue(cost>0n&&cost<=principal&&cost*m.baseReserve*10000n<=units*effectiveQuote*(10000n+BigInt(policy.maximumPriceImpactBps)),'PRICE_IMPACT_LIMIT');
  return {tokenUnits:units.toString(),expectedPrincipalLamports:cost.toString(),maxQuoteLamports:min(principal,(cost*(10000n+BigInt(policy.maximumSlippageBps))+9999n)/10000n).toString()};
}
export async function workerPurchaseInstructions(m,terms) {
  requireValue(terms.targetMint===m.mint.toBase58()&&terms.tokenProgram===m.program.toBase58()&&terms.decimals===m.mintState.decimals&&terms.venue===(m.pool?'pool':'curve'),'MARKET_IDENTITY_CHANGED');
  const buyback=key(terms.buybackRecipient);requireValue(m.global.buybackFeeRecipients.some(p=>p.equals(buyback)),'PROTOCOL_FEE_RECIPIENT_CHANGED');
  const baseInfo=terms.createBaseAta?null:m.baseInfo;requireValue(terms.createBaseAta||baseInfo,'TOKEN_ACCOUNT_DISAPPEARED');
  let instructions;
  if(m.pool){
    const state={globalConfig:{...m.global,buybackFeeRecipients:[buyback]},feeConfig:m.feeConfig,poolKey:m.poolKey,pool:m.pool,
      baseTokenProgram:m.program,quoteTokenProgram:token,baseMint:m.mint,baseMintAccount:m.mintState,user:m.worker,
      userBaseTokenAccount:m.baseAta,userQuoteTokenAccount:m.quoteAta,userBaseAccountInfo:baseInfo,userQuoteAccountInfo:null};
    instructions=await pumpSwap.PUMP_AMM_SDK.buyV2Instructions(state,bn(terms.tokenUnits),bn(terms.maxQuoteLamports));
    instructions=instructions.map(ix=>ix.programId.equals(spl.ASSOCIATED_TOKEN_PROGRAM_ID)&&ix.keys[1]?.pubkey.equals(m.quoteAta)?
      spl.createAssociatedTokenAccountInstruction(m.worker,m.quoteAta,m.worker,native,token):ix);
  }else{
    const fee=key(terms.feeRecipient);requireValue(m.global.feeRecipient.equals(fee)||(m.global.feeRecipients??[]).some(p=>p.equals(fee)),'PROTOCOL_FEE_RECIPIENT_CHANGED');
    instructions=terms.createBaseAta?[spl.createAssociatedTokenAccountIdempotentInstruction(m.worker,m.baseAta,m.worker,m.mint,m.program)]:[];
    instructions.push(await pump.PUMP_SDK.getBuyV2InstructionRaw({mint:m.mint,user:m.worker,creator:m.curve.creator,amount:bn(terms.tokenUnits),quoteAmount:bn(terms.maxQuoteLamports),feeRecipient:fee,buybackFeeRecipient:buyback,tokenProgram:m.program,quoteMint:native,quoteTokenProgram:token}));
  }
  instructions.push(spl.createBurnCheckedInstruction(m.baseAta,m.mint,m.worker,BigInt(terms.tokenUnits),m.mintState.decimals,[],m.program));
  requireValue(instructions.every(ix=>!ix.programId.equals(SystemProgram.programId)||ix.keys[0].pubkey.equals(m.worker)&&ix.keys[1].pubkey.equals(m.quoteAta)),'UNAPPROVED_WORKER_TRANSFER');
  return instructions;
}
