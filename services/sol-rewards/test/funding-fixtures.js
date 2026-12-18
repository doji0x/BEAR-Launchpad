import bs58 from 'bs58';
import { pump } from '../src/pump-adapter.js';
import { transactionInvocations } from '../src/reward-proof.js';
import { rewardFixture } from './reward-fixtures.js';
import { lockSnapshot, lookupTable, web3, spl, key, blockhash, BN } from './launch-fixtures.js';

// SDK-encoded transaction and RPC metadata. No live execution is claimed.
export async function fundingFixture({ curveFee = 10000n,poolFee = 0n,graduated = false,openingAuthority = 0,openingAta = 0,externalFunding = 0n,forwarded = poolFee,donation = 0n,fixture,slot = 200,payer = web3.Keypair.generate() } = {}) {
  const total=curveFee+(graduated ? forwarded : 0n)+donation, treasury=total/10n, worker=total-treasury;
  const f=await rewardFixture({ fixture,slot,amount: worker,treasury }), snapshot=await lockSnapshot(f,graduated);
  const mint=key(f.intent.sourceMint),config=pump.feeSharingConfigPda(mint),vault=pump.creatorVaultPda(config),authority=pump.ammCreatorVaultPda(config);
  const ata=spl.getAssociatedTokenAddressSync(spl.NATIVE_MINT,authority,true,spl.TOKEN_PROGRAM_ID);
  const pool=pump.canonicalPumpPoolPdaWithQuote(mint,spl.NATIVE_MINT),poolAta=spl.getAssociatedTokenAddressSync(spl.NATIVE_MINT,pool,true,spl.TOKEN_PROGRAM_ID);
  const common={ payer: payer.publicKey,mint,quoteMint: spl.NATIVE_MINT,quoteTokenProgram: spl.TOKEN_PROGRAM_ID };
  const instructions=[web3.ComputeBudgetProgram.setComputeUnitLimit({ units: 600000 }),await pump.PUMP_SDK.sweepCreatorFeeInstruction({ ...common,creator: config })];
  const eventIx=(amm,name,values) => {
    const program=amm ? pump.getPumpAmmProgram(null) : pump.getPumpProgram(null),authority=amm ? pump.PUMP_AMM_EVENT_AUTHORITY_PDA : pump.PUMP_EVENT_AUTHORITY_PDA;
    return new web3.TransactionInstruction({ programId: amm ? pump.PUMP_AMM_PROGRAM_ID : pump.PUMP_PROGRAM_ID,keys: [{ pubkey: authority,isSigner: false,isWritable: false }],
      data: Buffer.concat([Buffer.from('e445a52e51cb9a1d','hex'),Buffer.from(program.idl.events.find(e => e.name===name).discriminator),program.coder.types.encode(name,values)]) });
  };
  const curveEvent=eventIx(false,'sweepBondingCurveFeeEvent',{ timestamp: new BN(1),mint,bondingCurve: pump.bondingCurvePda(mint),quoteMint: spl.NATIVE_MINT,recipient: vault,amount: new BN(curveFee.toString()),bucket: 1 });
  const groups=[{ index: 1,instructions: [curveEvent] }];
  if (graduated) {
    instructions.push(await pump.PUMP_SDK.sweepPoolCreatorFeeInstruction({ ...common,coinCreator: config }),await pump.PUMP_SDK.transferCreatorFeesToPumpV2(common));
    const poolEvent=eventIx(true,'sweepPoolFeeEvent',{ timestamp: new BN(1),pool,baseMint: mint,quoteMint: spl.NATIVE_MINT,recipient: authority,payer: payer.publicKey,amount: new BN(poolFee.toString()),bucket: 1 });
    const poolInner=[];
    if (externalFunding>0n) poolInner.push(web3.SystemProgram.transfer({ fromPubkey: payer.publicKey,toPubkey: authority,lamports: externalFunding }));
    poolInner.push(spl.createTransferCheckedInstruction(poolAta,spl.NATIVE_MINT,ata,pool,poolFee,9),poolEvent);
    groups.push({ index: 2,instructions: poolInner });
    groups.push({ index: 3,instructions: [spl.createCloseAccountInstruction(ata,authority,authority),web3.SystemProgram.transfer({ fromPubkey: authority,toPubkey: vault,lamports: forwarded })] });
  }
  const payoutIndex=instructions.length;
  instructions.push(await pump.PUMP_SDK.distributeCreatorFees({ mint,sharingConfig: snapshot.objects.config,sharingConfigAddress: config }));
  groups.push({ index: payoutIndex,instructions: [web3.SystemProgram.transfer({ fromPubkey: vault,toPubkey: key(f.policy.treasuryAddress),lamports: treasury }),
    web3.SystemProgram.transfer({ fromPubkey: vault,toPubkey: key(f.policy.workerAddress),lamports: worker }),
    new web3.TransactionInstruction({ programId: pump.PUMP_PROGRAM_ID,keys: [{ pubkey: pump.PUMP_EVENT_AUTHORITY_PDA,isSigner: false,isWritable: false }],data: f.eventData })] });
  const table=lookupTable([...new Set(instructions.flatMap(ix => ix.keys.filter(k => !k.isSigner).map(k => k.pubkey.toBase58())))]);
  const message=new web3.TransactionMessage({ payerKey: payer.publicKey,recentBlockhash: blockhash,instructions }).compileToV0Message([table]);
  const signed=new web3.VersionedTransaction(message); signed.sign([payer]);
  const keys=message.getAccountKeys({ addressLookupTableAccounts: [table] }),addresses=keys.keySegments().flat().map(k => k.toBase58());
  const compile=ix => ({ programIdIndex: addresses.indexOf(ix.programId.toBase58()),accounts: ix.keys.map(k => addresses.indexOf(k.pubkey.toBase58())),data: bs58.encode(ix.data),stackHeight: 2 });
  const preBalances=addresses.map(() => 0);
  if (graduated) { preBalances[addresses.indexOf(authority.toBase58())]=openingAuthority; preBalances[addresses.indexOf(ata.toBase58())]=openingAta; }
  const tx={ slot,version: 0,transaction: { message,signatures: signed.signatures.map(s => bs58.encode(s)) },meta: { err: null,preBalances,loadedAddresses: keys.accountKeysFromLookups,
    innerInstructions: groups.map(g => ({ index: g.index,instructions: g.instructions.map(compile) })),logMessages: [] } };
  const refreshLogs=() => {
    const nodes=transactionInvocations(tx),logs=[];
    const walk=n => { logs.push(`Program ${n.programId} invoke [${n.depth}]`); n.children.forEach(walk); logs.push(`Program ${n.programId} success`); };
    nodes.filter(n => !n.parent).forEach(walk); tx.meta.logMessages=logs;
  };
  refreshLogs();
  const signature=tx.transaction.signatures[0],connection={ ...snapshot.connection,getTransaction: async () => tx,
    getMultipleAccountsInfoAndContext: async keys => ({ ...await snapshot.connection.getMultipleAccountsInfoAndContext(keys),context: { slot: 500 } }) };
  return { ...f,snapshot,tx,signature,connection,refreshLogs,payoutIndex,payer,
    args: { ...f.args,connection,signature } };
}
