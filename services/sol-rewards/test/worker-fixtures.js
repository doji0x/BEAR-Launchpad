import bs58 from 'bs58';
import { readFile } from 'node:fs/promises';
import { validatePolicy } from '../../../base44/shared/solRewards/policy.js';
import { canonicalJson,sha256 } from '../../../base44/shared/solRewards/primitives.js';
import { launchFixture,lockSnapshot,lookupInfo,lookupTable,info,key,web3,spl,BN,blockhash } from './launch-fixtures.js';
import { publicKey } from './fixtures.js';
import { pump,pumpSwap } from '../src/pump-adapter.js';
import { lookupAddressesFor } from '../src/launch.js';
import { readWorkerMarket,workerPurchaseInstructions,quoteWorkerPurchase } from '../src/worker-market.js';
import { prepareWorkerTransaction,approvedWorkerTransaction } from '../src/worker-builder.js';
import { restoreLookupTables } from '../src/launch-registry.js';
import { transactionInvocations } from '../src/reward-proof.js';
import { instructionAccounts,instructionIs } from '../src/chain-evidence.js';

export function tokenInfo(mint,owner,amount,program=spl.TOKEN_PROGRAM_ID,{native=false}={}) {
  const data=Buffer.alloc(165);spl.AccountLayout.encode({mint,owner,amount,delegateOption:0,delegate:web3.PublicKey.default,state:1,isNativeOption:native?1:0,isNative:0n,delegatedAmount:0n,closeAuthorityOption:0,closeAuthority:web3.PublicKey.default},data);return info(program,data);
}
const defaults=(type,idl)=>{
  if(type==='pubkey')return key(publicKey('fixture-default'));
  if(type==='bool')return false;
  if(['u8','u16','u32'].includes(type))return 0;
  if(['u64','u128','i64'].includes(type))return new BN(0);
  if(type.array)return Array.from({length:type.array[1]},()=>defaults(type.array[0],idl));
  if(type.vec)return [];
  if(type.defined)return Object.fromEntries(idl.types.find(t=>t.name===type.defined.name).type.fields.map(f=>[f.name,defaults(f.type,idl)]));
  throw new Error('FIXTURE_UNKNOWN_TYPE');
};
export async function workerFixture({graduated=false,legacy=false,purpose='child',baseFixture,wallet=web3.Keypair.generate()}={}) {
  const f=baseFixture??await launchFixture();f.policy={...f.policy,workerAddress:wallet.publicKey.toBase58(),maximumPriceImpactBps:500};f.intent.policyHash=(await validatePolicy(f.policy)).policyHash;
  const snapshot=await lockSnapshot(f,purpose!=='official'&&graduated),target=purpose==='official'?f.policy.officialMint:f.intent.sourceMint,marketFixture={...f,intent:{...f.intent,sourceMint:target}};
  const marketSnapshot=await lockSnapshot(marketFixture,graduated),mint=key(target),program=legacy?spl.TOKEN_PROGRAM_ID:spl.TOKEN_2022_PROGRAM_ID;
  marketSnapshot.state[0].owner=program;
  const poolKey=pump.canonicalPumpPoolPdaWithQuote(mint,spl.NATIVE_MINT),poolBase=spl.getAssociatedTokenAddressSync(mint,poolKey,true,program),poolQuote=spl.getAssociatedTokenAddressSync(spl.NATIVE_MINT,poolKey,true);
  if(graduated){Object.assign(marketSnapshot.objects.pool,{poolBaseTokenAccount:poolBase,poolQuoteTokenAccount:poolQuote});marketSnapshot.state[3].data=await pump.getPumpAmmProgram(null).coder.accounts.encode('pool',marketSnapshot.objects.pool);}
  const map=new Map(),set=(k,v)=>map.set(k.toBase58(),v);
  [mint,pump.bondingCurvePda(mint),poolKey].forEach((k,i)=>set(k,marketSnapshot.state[[0,2,3][i]]));
  const reviewed=JSON.parse(await readFile(new URL('../../../docs/sol-rewards/sdk-review-2026-12-09.evidence.json',import.meta.url),'utf8'));
  set(pump.GLOBAL_PDA,info(pump.PUMP_PROGRAM_ID,Buffer.from(reviewed.mainnetGlobal.dataBase64,'base64')));
  const fees={lpFeeBps:new BN(20),protocolFeeBps:new BN(30),creatorFeeBps:new BN(30)};
  const feeCoder=pump.getPumpFeeProgram(null).coder,feeData=Buffer.alloc(4097);
  (await feeCoder.accounts.encode('feeConfig',{bump:255,admin:wallet.publicKey,flatFees:fees,feeTiers:[{marketCapLamportsThreshold:new BN(0),fees}],stableFeeTiers:[],exoticFlatFees:fees})).copy(feeData);
  set(pump.PUMP_FEE_CONFIG_PDA,info(pump.PUMP_FEE_PROGRAM_ID,feeData));set(pumpSwap.PUMP_AMM_FEE_CONFIG_PDA,info(pump.PUMP_FEE_PROGRAM_ID,feeData));
  const amm=pump.getPumpAmmProgram(null),global=defaults({defined:{name:'globalConfig'}},amm.idl);global.buybackFeeRecipients=Array(8).fill(key(publicKey('buyback')));global.protocolFeeRecipients=Array(8).fill(key(publicKey('protocol')));
  set(pumpSwap.GLOBAL_CONFIG_PDA,info(pump.PUMP_AMM_PROGRAM_ID,await amm.coder.accounts.encode('globalConfig',global)));
  set(poolBase,tokenInfo(mint,poolKey,800000000000000n,program));set(poolQuote,tokenInfo(spl.NATIVE_MINT,poolKey,30000000000n,spl.TOKEN_PROGRAM_ID,{native:true}));
  set(spl.getAssociatedTokenAddressSync(spl.NATIVE_MINT,global.buybackFeeRecipients[0],true),tokenInfo(spl.NATIVE_MINT,global.buybackFeeRecipients[0],0n,spl.TOKEN_PROGRAM_ID,{native:true}));
  snapshot.pins.flatMap(p=>[p.programId,p.programDataAddress]).forEach((k,i)=>map.set(k,snapshot.accounts[i]));
  const state={slot:500,height:500,fee:5000,simulationError:null,sends:[],status:null,transactions:new Map(),rent:1000};
  const source={source_mint:f.intent.sourceMint,policy_hash:f.intent.policyHash,intent:f.intent,manifest:f.policy,program_pins:snapshot.pins,launch_slot:'100',launch_signature:bs58.encode(Buffer.alloc(64,8))};
  const connection={getGenesisHash:async()=> '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d',
    getMultipleAccountsInfoAndContext:async keys=>({context:{slot:state.slot},value:keys.length===10?[...snapshot.state,...snapshot.accounts]:keys.map(k=>map.get(k.toBase58())??null)}),
    getAccountInfoAndContext:async k=>({context:{slot:state.slot},value:map.get(k.toBase58())??null}),
    getLatestBlockhashAndContext:async()=>({context:{slot:state.slot},value:{blockhash,lastValidBlockHeight:600}}),getBlockHeight:async()=>state.height,
    getBlock:async()=>({blockHeight:state.blockHeight??state.height,blockhash}),
    getMinimumBalanceForRentExemption:async()=>state.rent,getFeeForMessage:async()=>({context:{slot:state.slot},value:state.fee}),
    isBlockhashValid:async()=>({context:{slot:state.slot},value:state.height<=600}),
    simulateTransaction:async()=>({context:{slot:state.slot},value:{err:state.simulationError,unitsConsumed:300000}}),
    getTransaction:async signature=>state.transactions.get(signature)??null,
    getSignatureStatuses:async()=>({context:{slot:state.slot},value:[state.status]}),
    sendRawTransaction:async bytes=>{state.sends.push(Buffer.from(bytes));return bs58.encode(web3.VersionedTransaction.deserialize(bytes).signatures[0]);},
  };
  const reservation={reservation_id:crypto.randomUUID(),worker_address:f.policy.workerAddress,source_mint:f.intent.sourceMint,policy_hash:f.intent.policyHash,purpose,target_mint:purpose==='collection'?null:target,principal_lamports:purpose==='collection'?'0':'1000000',fee_ceiling_lamports:'10000',rent_ceiling_lamports:'20000000'};
  // Table content is generated from the actual SDK instruction accounts.
  let ixs;
  if(purpose==='collection'){
    const common={payer:wallet.publicKey,mint:key(f.intent.sourceMint),quoteMint:spl.NATIVE_MINT,quoteTokenProgram:spl.TOKEN_PROGRAM_ID};
    ixs=[await pump.PUMP_SDK.sweepCreatorFeeInstruction({...common,creator:pump.feeSharingConfigPda(common.mint)})];
    if(graduated)ixs.push(await pump.PUMP_SDK.sweepPoolCreatorFeeInstruction({...common,coinCreator:snapshot.objects.pool.coinCreator}),await pump.PUMP_SDK.transferCreatorFeesToPumpV2(common));
    ixs.push(await pump.PUMP_SDK.distributeCreatorFees({mint:common.mint,sharingConfig:snapshot.objects.config,sharingConfigAddress:pump.feeSharingConfigPda(common.mint)}));
  }else{const m=await readWorkerMarket(connection,{targetMint:target,workerAddress:f.policy.workerAddress,programPins:source.program_pins,minimumSlot:100});const terms={targetMint:target,tokenProgram:program.toBase58(),decimals:6,venue:graduated?'pool':'curve',buybackRecipient:m.buyback.toBase58(),feeRecipient:m.feeRecipient?.toBase58()??null,createBaseAta:true,...quoteWorkerPurchase(m,f.policy,reservation.principal_lamports)};ixs=await workerPurchaseInstructions(m,terms);}
  const table=lookupTable(lookupAddressesFor(ixs));set(table.key,lookupInfo(table));
  const prepare=async()=>{
    const prepared=await prepareWorkerTransaction({connection,source,reservation,lookupAddresses:[table.key.toBase58()]});
    return {...reservation,attempt_id:crypto.randomUUID(),message_base64:prepared.messageBase64,message_hash:await sha256(prepared.messageBase64),terms:prepared.terms,terms_hash:await sha256(canonicalJson(prepared.terms)),lookup_tables:prepared.lookupTables,prepared_slot:prepared.preparedSlot,last_valid_block_height:prepared.lastValidBlockHeight,simulation_hash:prepared.simulationHash,reservation_status:'frozen',outcome:'signed',prepared};
  };
  return {f,snapshot,marketSnapshot,map,state,source,connection,wallet,reservation,table,prepare};
}

export async function purchaseExecution(f,row,{failed=false,principal=BigInt(row.terms.expectedPrincipalLamports),rent=1000n,fee=5000n,burnDelta=0n}={}) {
  const signed=row.prepared?.transaction??approvedWorkerTransaction(row);signed.sign([f.wallet]);
  row.signature=bs58.encode(signed.signatures[0]);row.transaction_base64=Buffer.from(signed.serialize()).toString('base64');row.transaction_hash=await sha256(row.transaction_base64);
  const keys=signed.message.getAccountKeys({addressLookupTableAccounts:restoreLookupTables(row.lookup_tables)}),all=keys.keySegments().flat(),index=k=>all.findIndex(p=>p.toBase58()===k.toBase58?.()||p.toBase58()===k);
  const tx={slot:501,version:0,transaction:{message:signed.message,signatures:[row.signature]},meta:{err:failed?{InstructionError:[3,'Custom']}:null,fee:Number(fee),
    preBalances:all.map((_,i)=>i===0?100000000:0),postBalances:all.map(()=>0),innerInstructions:[],logMessages:[],preTokenBalances:[],postTokenBalances:[],loadedAddresses:{writable:keys.accountKeysFromLookups.writable,readonly:keys.accountKeysFromLookups.readonly}}};
  const pool=row.terms.venue==='pool',root=transactionInvocations(tx).find(n=>instructionIs(n,'buyV2',pool)),a=instructionAccounts(root,'buyV2',pool),ata=pool?a.userBaseTokenAccount:a.associatedBaseUser;
  let previous=0n;
  if(!row.terms.createBaseAta){const existing=f.map.get(ata);previous=spl.unpackAccount(key(ata),existing,key(row.terms.tokenProgram)).amount;tx.meta.preBalances[index(ata)]=existing.lamports;
    tx.meta.preTokenBalances=[{accountIndex:index(ata),mint:row.target_mint,owner:row.worker_address,programId:row.terms.tokenProgram,uiTokenAmount:{amount:String(previous),decimals:6,uiAmount:0,uiAmountString:'0'}}];}
  const inner=ix=>({programIdIndex:index(ix.programId),accounts:ix.keys.map(k=>index(k.pubkey)),data:bs58.encode(ix.data),stackHeight:2});
  const base=spl.createTransferCheckedInstruction(key(pool?a.poolBaseTokenAccount:a.associatedBaseBondingCurve),key(row.target_mint),key(ata),key(pool?a.pool:a.bondingCurve),BigInt(row.terms.tokenUnits)+burnDelta,6,[],key(row.terms.tokenProgram));
  const payment=pool?spl.createTransferCheckedInstruction(key(a.userQuoteTokenAccount),spl.NATIVE_MINT,key(a.poolQuoteTokenAccount),f.wallet.publicKey,principal,9):web3.SystemProgram.transfer({fromPubkey:f.wallet.publicKey,toPubkey:key(a.bondingCurve),lamports:principal});
  tx.meta.innerInstructions=[{index:Number(root.path),instructions:[inner(payment),inner(base)]}];
  tx.meta.postBalances=[...tx.meta.preBalances];tx.meta.postBalances[0]-=Number(fee+(failed?0n:principal+rent));
  if(!failed){tx.meta.postBalances[index(pool?a.poolQuoteTokenAccount:a.bondingCurve)]+=Number(principal);tx.meta.postBalances[index(row.terms.createBaseAta?ata:a.userVolumeAccumulator)]+=Number(rent);}
  tx.meta.postTokenBalances=[{accountIndex:index(ata),mint:row.target_mint,owner:row.worker_address,programId:row.terms.tokenProgram,uiTokenAmount:{amount:String(previous+burnDelta),decimals:6,uiAmount:0,uiAmountString:'0'}}];
  if(!failed){const nodes=transactionInvocations(tx);const visit=n=>{tx.meta.logMessages.push(`Program ${n.programId} invoke [${n.depth}]`);n.children.forEach(visit);tx.meta.logMessages.push(`Program ${n.programId} success`);};nodes.filter(n=>!n.parent).forEach(visit);}
  f.state.slot=501;f.state.transactions.set(row.signature,tx);return tx;
}

export async function collectionExecution(f,row,distribution) {
  const signed=approvedWorkerTransaction(row);signed.sign([f.wallet]);row.signature=bs58.encode(signed.signatures[0]);row.transaction_base64=Buffer.from(signed.serialize()).toString('base64');row.transaction_hash=await sha256(row.transaction_base64);
  const keys=signed.message.getAccountKeys({addressLookupTableAccounts:restoreLookupTables(row.lookup_tables)}),all=keys.keySegments().flat(),old=distribution.tx;
  const oldKeys=old.transaction.message.getAccountKeys({accountKeysFromLookups:old.meta.loadedAddresses}).keySegments().flat();
  const mapIndex=i=>all.findIndex(k=>k.equals(oldKeys[i]));
  const tx={slot:501,version:0,transaction:{message:signed.message,signatures:[row.signature]},meta:{...old.meta,fee:5000,loadedAddresses:{writable:keys.accountKeysFromLookups.writable,readonly:keys.accountKeysFromLookups.readonly},innerInstructions:[],logMessages:[],preBalances:all.map(()=>0),postBalances:all.map(()=>0)}};
  for(const [i,k] of oldKeys.entries()){const n=all.findIndex(a=>a.equals(k));if(n>=0){tx.meta.preBalances[n]=old.meta.preBalances?.[i]??0;tx.meta.postBalances[n]=old.meta.postBalances?.[i]??0;}}
  for(const g of old.meta.innerInstructions){const ix=old.transaction.message.compiledInstructions[g.index],root=signed.message.compiledInstructions.findIndex(n=>all[n.programIdIndex].equals(oldKeys[ix.programIdIndex])&&Buffer.from(n.data).equals(Buffer.from(ix.data)));if(root<0)throw new Error('FIXTURE_MISSING_COLLECTION_ROOT');
    tx.meta.innerInstructions.push({index:root,instructions:g.instructions.map(n=>({...n,programIdIndex:mapIndex(n.programIdIndex),accounts:n.accounts.map(mapIndex)}))});}
  const nodes=transactionInvocations(tx),visit=n=>{tx.meta.logMessages.push(`Program ${n.programId} invoke [${n.depth}]`);n.children.forEach(visit);tx.meta.logMessages.push(`Program ${n.programId} success`);};nodes.filter(n=>!n.parent).forEach(visit);
  f.state.slot=501;f.state.transactions.set(row.signature,tx);return tx;
}
