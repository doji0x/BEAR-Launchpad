import { PublicKey, SystemProgram } from '@solana/web3.js';
import { NATIVE_MINT, TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync } from '@solana/spl-token';
import { canonicalJson, requireValue, sha256 } from '../../../base44/shared/solRewards/primitives.js';
import { pump } from './pump-adapter.js';
import { authenticatedEvent, instructionAccounts, instructionIs } from './chain-evidence.js';

const min=(a,b)=>a<b?a:b, max=(a,b)=>a>b?a:b, key=s=>new PublicKey(s);
export function feeHistoryAccounts(sourceMint) {
  const mint=key(sourceMint),config=pump.feeSharingConfigPda(mint),vault=pump.creatorVaultPda(config),authority=pump.ammCreatorVaultPda(config);
  const ata=getAssociatedTokenAddressSync(NATIVE_MINT,authority,true,TOKEN_PROGRAM_ID);
  return { config: config.toBase58(),vault: vault.toBase58(),authority: authority.toBase58(),ata: ata.toBase58(),
    pool: pump.canonicalPumpPoolPdaWithQuote(mint,NATIVE_MINT).toBase58(),curve: pump.bondingCurvePda(mint).toBase58() };
}
const same=(node,ix)=>node.programId===ix.programId.toBase58() && node.data.equals(ix.data) && canonicalJson(node.accounts)===canonicalJson(ix.keys.map(k=>k.pubkey.toBase58()));
const systemTransfer=node=>node.programId===SystemProgram.programId.toBase58() && node.data.length===12 && node.data.readUInt32LE(0)===2 && node.accounts.length===2;
const tokenTransfer=node=>node.programId===TOKEN_PROGRAM_ID.toBase58() && ((node.data[0]===3 && node.data.length===9 && node.accounts.length===3)||(node.data[0]===12 && node.data.length===10 && node.accounts.length===4));

// Pure replay of one authenticated transaction. All tracked native movement
// must be explained; account assignment/authority changes and unknown debits
// stop the history. Unknown inflows never create a fee entitlement.
export async function replayFeeHistory({ chain,sourceMint,prior={},floors,payouts=[] }) {
  const a=feeHistoryAccounts(sourceMint),tracked=[a.vault,a.authority,a.ata],state={},flows=[],qualifications=[];
  for(const address of tracked) {
    const i=chain.keys.indexOf(address); if(i<0) { if(prior[address]) state[address]={...prior[address]}; continue; }
    requireValue(!prior[address] || prior[address].balance===chain.pre[i].toString(),'FEE_HISTORY_DISCONTINUITY');
    const floor=BigInt(floors[address]);
    state[address]={ balance: chain.pre[i].toString(),known: min(BigInt(prior[address]?.known??'0'),max(0n,chain.pre[i]-floor)).toString() };
  }
  if(chain.tx.meta.err!==null) {
    for(const address of tracked) { const i=chain.keys.indexOf(address); if(i>=0) requireValue(chain.pre[i]===chain.post[i],'FAILED_FEE_HISTORY_CHANGED'); }
    return { state,flows,qualifications };
  }
  const knownTransfers=new Set(),directCredits=new Map(),skip=new Set();
  for(const node of chain.nodes.filter(n=>n.committed)) {
    const curveSweep=instructionIs(node,'sweepCreatorFee'),poolSweep=instructionIs(node,'sweepCreatorFee',true);
    if(curveSweep || poolSweep) {
      const accounts=instructionAccounts(node,'sweepCreatorFee',poolSweep);
      if((poolSweep ? accounts.pool : accounts.baseMint)!==(poolSweep ? a.pool : sourceMint)) continue;
      const payer=key(node.accounts[0]),common={payer,mint:key(sourceMint),quoteMint:NATIVE_MINT,quoteTokenProgram:TOKEN_PROGRAM_ID};
      const expected=poolSweep ? await pump.PUMP_SDK.sweepPoolCreatorFeeInstruction({...common,coinCreator:key(a.config)}) : await pump.PUMP_SDK.sweepCreatorFeeInstruction({...common,creator:key(a.config)});
      requireValue(same(node,expected),'FEE_HISTORY_SWEEP_MISMATCH');
      const decoded=authenticatedEvent(node,poolSweep?'sweepPoolFeeEvent':'sweepBondingCurveFeeEvent',poolSweep,{allowMissing:true});
      if(!decoded) continue;
      const event=decoded.value;
      requireValue(event.bucket===1 && [PublicKey.default,NATIVE_MINT].some(k=>event.quoteMint.equals(k)) && event.recipient.toBase58()===(poolSweep?a.authority:a.vault) &&
        (poolSweep ? event.pool.toBase58()===a.pool && event.baseMint.toBase58()===sourceMint && event.payer.equals(payer) : event.mint.toBase58()===sourceMint && event.bondingCurve.toBase58()===a.curve),'FEE_HISTORY_EVENT_MISMATCH');
      const amount=BigInt(event.amount.toString());
      if(!poolSweep) directCredits.set(node.path,{to:a.vault,amount});
      else {
        const transfers=node.children.filter(n=>n.committed && tokenTransfer(n) && n.accounts[n.data[0]===12?2:1]===a.ata);
        requireValue(transfers.length===(amount>0n?1:0),'FEE_HISTORY_TRANSFER_MISMATCH');
        if(amount>0n) {
          const t=transfers[0],checked=t.data[0]===12;
          const poolAta=getAssociatedTokenAddressSync(NATIVE_MINT,key(a.pool),true,TOKEN_PROGRAM_ID).toBase58();
          requireValue(t.accounts[0]===poolAta && t.accounts[checked?3:2]===a.pool && t.data.readBigUInt64LE(1)===amount && (!checked||t.accounts[1]===NATIVE_MINT.toBase58()&&t.data[9]===9),'FEE_HISTORY_TRANSFER_MISMATCH');
          knownTransfers.add(t.path);
        }
      }
    }
    for(const amm of [false,true]) for(const name of ['buy','sell','buyV2','sellV2','buyV3','sellV3','buyExactQuoteInV3','buyExactSolIn','buyExactQuoteIn','buyExactQuoteInV2']) {
      if(!instructionIs(node,name,amm)) continue;
      const accounts=instructionAccounts(node,name,amm);
      if((amm?accounts.pool:(accounts.mint??accounts.baseMint))!==(amm?a.pool:sourceMint)) continue;
      const event=authenticatedEvent(node,amm?(name.startsWith('sell')?'sellEvent':'buyEvent'):'tradeEvent',amm).value;
      requireValue((amm?event.pool.toBase58():event.mint.toBase58())===(amm?a.pool:sourceMint) && (amm?event.coinCreator:event.creator).toBase58()===a.config,'FEE_HISTORY_EVENT_MISMATCH');
      const amount=BigInt((amm?event.coinCreatorFee:event.creatorFee).toString());
      // Retained-v2 fee counters are certified on their eventual sweep, never
      // once on accrual and again on withdrawal.
      if(name.endsWith('V2') || name.endsWith('V3') || BigInt(event.creatorFeeUnclaimed?.toString()??'0')>0n || amount===0n) continue;
      requireValue(amm?accounts.coinCreatorVaultAuthority===a.authority&&accounts.coinCreatorVaultAta===a.ata&&accounts.baseMint===sourceMint&&accounts.quoteMint===NATIVE_MINT.toBase58()&&accounts.quoteTokenProgram===TOKEN_PROGRAM_ID.toBase58():accounts.creatorVault===a.vault&&accounts.bondingCurve===a.curve,'FEE_HISTORY_EVENT_MISMATCH');
      const transfers=node.children.filter(n=>n.committed && (amm ? tokenTransfer(n)&&n.accounts[n.data[0]===12?2:1]===a.ata : systemTransfer(n)&&n.accounts[1]===a.vault));
      // Legacy curve sells debit program-owned curve lamports directly. The
      // authenticated fee event plus exact whole-vault balance replay proves
      // the credit; requiring a System CPI here would miss valid sell fees.
      if(!amm&&name==='sell'&&transfers.length===0){directCredits.set(node.path,{to:a.vault,amount});continue;}
      requireValue(transfers.length===1,'FEE_HISTORY_TRANSFER_REQUIRED');
      const t=transfers[0]; requireValue((amm?t.data.readBigUInt64LE(1):t.data.readBigUInt64LE(4))===amount,'FEE_HISTORY_TRANSFER_MISMATCH');
      requireValue(amm?t.accounts[0]===(name==='sell'?accounts.poolQuoteTokenAccount:accounts.userQuoteTokenAccount)&&t.accounts[t.data[0]===12?3:2]===(name==='sell'?a.pool:accounts.user):t.accounts[0]===accounts.user,'FEE_HISTORY_TRANSFER_MISMATCH');
      if(amm && t.data[0]===12) requireValue(t.accounts[1]===NATIVE_MINT.toBase58() && t.data[9]===9,'FEE_HISTORY_TRANSFER_MISMATCH');
      knownTransfers.add(t.path);
    }
  }
  const move=(from,to,amount,certified=false,path='')=>{
    requireValue(amount>=0n,'FEE_HISTORY_TRANSFER_MISMATCH'); let known=certified?amount:0n;
    if(state[from]) {
      const balance=BigInt(state[from].balance),availableKnown=BigInt(state[from].known),floor=BigInt(floors[from]);
      requireValue(balance>=amount,'FEE_HISTORY_UNMODELED_FLOW');
      known=max(0n,amount-max(0n,balance-floor-availableKnown)); known=min(known,availableKnown);
      // Ambiguous partial outflows may reduce both lower bounds. They never
      // permit the same fee to remain at the source and qualify at the target.
      state[from]={balance:(balance-amount).toString(),known:max(0n,availableKnown-amount).toString()};
    }
    if(state[to]) {
      const balance=BigInt(state[to].balance)+amount;
      state[to]={balance:balance.toString(),known:min(BigInt(state[to].known)+known,max(0n,balance-BigInt(floors[to]))).toString()};
    }
    flows.push({path,from:from??null,to:to??null,amount:amount.toString(),known:known.toString()});return known;
  };
  for(const node of chain.nodes.filter(n=>n.committed)) {
    if(skip.has(node.path)) continue;
    const credit=directCredits.get(node.path); if(credit) move(null,credit.to,credit.amount,true,node.path);
    const payout=payouts.find(p=>p.evidence.instructionPath===node.path);
    if(payout) {
      const e=payout.evidence,known=move(a.vault,null,BigInt(e.paidLamports),false,node.path);
      if(BigInt(e.workerLamports)>0n)qualifications.push({payoutEvidenceHash:payout.evidenceHash,instructionPath:node.path,qualifiedWorkerLamports:min(BigInt(e.workerLamports),known*9n/10n).toString()});
      node.children.forEach(n=>skip.add(n.path));continue;
    }
    if(node.programId===SystemProgram.programId.toBase58() && node.accounts.some(x=>tracked.includes(x))) {
      const kind=node.data.readUInt32LE(0);
      if(systemTransfer(node)) move(node.accounts[0],node.accounts[1],node.data.readBigUInt64LE(4),knownTransfers.has(node.path),node.path);
      else if(kind===0 && node.data.length===52 && node.accounts.length===2 && !tracked.includes(node.accounts[0]) && node.accounts[1]===a.ata)
        move(node.accounts[0],node.accounts[1],node.data.readBigUInt64LE(4),false,node.path);
      else requireValue(false,'FEE_HISTORY_AUTHORITY_CHANGE');
    }
    if(node.programId===TOKEN_PROGRAM_ID.toBase58() && node.accounts.includes(a.ata)) {
      const kind=node.data[0];
      if(tokenTransfer(node)) {
        const checked=kind===12;
        if(checked) requireValue(node.accounts[1]===NATIVE_MINT.toBase58()&&node.data[9]===9,'FEE_HISTORY_TOKEN_MISMATCH');
        move(node.accounts[0],node.accounts[checked?2:1],node.data.readBigUInt64LE(1),knownTransfers.has(node.path),node.path);
      } else if(kind===9 && node.data.length===1 && node.accounts.length===3 && node.accounts[0]===a.ata && node.accounts[2]===a.authority) {
        move(a.ata,node.accounts[1],BigInt(state[a.ata].balance),false,node.path);
      } else requireValue([1,16,18,17].includes(kind),'FEE_HISTORY_AUTHORITY_CHANGE');
    }
  }
  for(const address of tracked) {
    const i=chain.keys.indexOf(address);if(i<0)continue;
    requireValue(BigInt(state[address].balance)===chain.post[i],'FEE_HISTORY_UNMODELED_FLOW');
  }
  const evidence={schemaVersion:1,method:'canonical-fee-history/v1',sourceMint,signature:chain.tx.transaction.signatures[0],slot:chain.tx.slot.toString(),messageHash:chain.messageHash,prior,state,flows,qualifications};
  return {state,flows,qualifications,evidence,evidenceHash:await sha256(canonicalJson(evidence))};
}
