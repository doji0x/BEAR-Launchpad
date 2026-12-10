import bs58 from 'bs58';
import { web3,blockhash } from './launch-fixtures.js';
import { transactionInvocations } from '../src/reward-proof.js';
import { feeHistoryAccounts } from '../src/fee-history-proof.js';

export function historyTransaction(f,indices,{slot=200,pre={},post={}}={}) {
  const old=f.tx.transaction.message.getAccountKeys({accountKeysFromLookups:f.tx.meta.loadedAddresses});
  const original=web3.TransactionMessage.decompile(f.tx.transaction.message,{accountKeysFromLookups:f.tx.meta.loadedAddresses});
  const message=new web3.TransactionMessage({payerKey:f.payer.publicKey,recentBlockhash:blockhash,instructions:indices.map(i=>original.instructions[i])}).compileToV0Message();
  const signed=new web3.VersionedTransaction(message);signed.sign([f.payer]);const keys=message.getAccountKeys(),all=keys.keySegments().flat().map(k=>k.toBase58());
  const tx={slot,version:0,transaction:{message,signatures:signed.signatures.map(s=>bs58.encode(s))},meta:{err:null,fee:5000,
    loadedAddresses:{writable:[],readonly:[]},preBalances:all.map(a=>Number(pre[a]??0)),postBalances:all.map(a=>Number(post[a]??pre[a]??0)),innerInstructions:[],logMessages:[]}};
  indices.forEach((oldIndex,index)=>{
    const group=f.tx.meta.innerInstructions.find(g=>g.index===oldIndex); if(!group)return;
    tx.meta.innerInstructions.push({index,instructions:group.instructions.map(ix=>({...ix,programIdIndex:all.indexOf(old.get(ix.programIdIndex).toBase58()),accounts:ix.accounts.map(i=>all.indexOf(old.get(i).toBase58()))}))});
  });
  const nodes=transactionInvocations(tx),walk=n=>{tx.meta.logMessages.push(`Program ${n.programId} invoke [${n.depth}]`);n.children.forEach(walk);tx.meta.logMessages.push(`Program ${n.programId} success`);};nodes.filter(n=>!n.parent).forEach(walk);
  return tx;
}
export const historyFloors=(mint)=>Object.fromEntries(Object.entries(feeHistoryAccounts(mint)).filter(([k])=>['vault','authority','ata'].includes(k)).map(([,v])=>[v,'0']));
