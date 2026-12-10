import bs58 from 'bs58';
import { validatePolicy } from '../../../base44/shared/solRewards/policy.js';
import { launchFixture, web3, key, blockhash } from './launch-fixtures.js';
import { mint } from './fixtures.js';
import { fundingFixture } from './funding-fixtures.js';
import { enrollCashFixture } from './cash-enrollment-fixture.js';
import { createRewardIndexer } from '../src/reward-indexer.js';
import { createCashIndexer } from '../src/cash-indexer.js';
import { createCashCredits } from '../src/cash-rewards.js';
import { createCashReservations } from '../src/cash-reservations.js';
import { MAINNET_GENESIS } from '../src/launch.js';
import { pump } from '../src/pump-adapter.js';
let serial=40000;
const listed=(signature,slot,err=null) => ({ signature,slot,err,confirmationStatus: 'finalized',memo: null,blockTime: null });

export function transferFixture({ workerAddress,amount=100000000n,slot=150,payer=web3.Keypair.generate(),to=workerAddress,version=0 }) {
  const builder=new web3.TransactionMessage({ payerKey: payer.publicKey,recentBlockhash: blockhash,
    instructions: [web3.SystemProgram.transfer({ fromPubkey: payer.publicKey,toPubkey: key(to),lamports: amount })] });
  const message=version === 'legacy' ? builder.compileToLegacyMessage() : builder.compileToV0Message();
  const signed=new web3.VersionedTransaction(message); signed.sign([payer]);
  const signature=bs58.encode(signed.signatures[0]);
  return { signature,slot,version,transaction: { message,signatures: [signature] },meta: { err: null,innerInstructions: [],logMessages: [],loadedAddresses: { writable: [],readonly: [] } } };
}
export async function cashFixture({ owner,indexerPool,cashPool,reserverPool,count=2,donation=0n,curveFee=10000n,policyPatch={} }) {
  const wallet=web3.Keypair.generate(),workerAddress=wallet.publicKey.toBase58(),sources=[],transactions=new Map(),history=[],sourceSignatures=new Map();
  const state={ balance: 0n,bankSlot: 120,missing: false,history,transactions };
  for (let i=0;i<count;i++) {
    const base=await launchFixture({ sourceMint: mint(serial++) }); base.policy={ ...base.policy,workerAddress,...policyPatch };
    base.intent.policyHash=(await validatePolicy(base.policy)).policyHash;
    const f=await fundingFixture({ fixture: base,slot: 200+i,donation,curveFee });
    f.launchSignature=await enrollCashFixture(owner,f); sources.push(f);
    sourceSignatures.set(f.intent.sourceMint,new Set([f.signature]));
  }
  const connection={
    getGenesisHash: async () => MAINNET_GENESIS,
    getAccountInfoAndContext: async (address,options) => {
      if (address.toBase58() !== workerAddress) throw new Error('FIXTURE_WRONG_WORKER');
      return { context: { slot: Math.max(state.bankSlot,options.minContextSlot) },value: state.balance===0n ? null :
        { owner: web3.SystemProgram.programId,executable: false,data: Buffer.alloc(0),lamports: Number(state.balance),rentEpoch: 0 } };
    },
    getMultipleAccountsInfoAndContext: async keys => {
      const f=sources.find(s => s.intent.sourceMint===keys[0].toBase58());
      if (!f) throw new Error('FIXTURE_WRONG_SOURCE');
      const result=await f.snapshot.connection.getMultipleAccountsInfoAndContext(keys);
      return { ...result,context: { slot: state.bankSlot } };
    },
    getTransaction: async signature => state.missing ? null : transactions.get(signature) ?? null,
    getBlock: async slot => ({ blockhash,signatures:[...transactions.values()].filter(t=>t.slot===slot).map(t=>t.transaction.signatures[0]) }),
    getSignaturesForAddress: async (address,options,commitment) => {
      if (commitment !== 'finalized') throw new Error('FIXTURE_UNFINALIZED');
      const source=sources.find(s => pump.feeSharingConfigPda(key(s.intent.sourceMint)).equals(address));
      const list=source ? history.filter(item => sourceSignatures.get(source.intent.sourceMint).has(item.signature)).concat(listed(source.launchSignature,100)) : history;
      const start=options.before ? list.findIndex(i => i.signature===options.before)+1 : 0;
      return list.slice(start,start+options.limit);
    },
  };
  const observer=createCashIndexer({ pool: cashPool,connection }),credits=createCashCredits({ pool: cashPool,connection }),reserver=createCashReservations({ pool: reserverPool,connection });
  await observer.open({ sourceMint: sources[0].intent.sourceMint });
  const add=(tx,credit) => {
    const keys=tx.transaction.message.getAccountKeys({ accountKeysFromLookups: tx.meta.loadedAddresses }),all=keys.keySegments().flat(),index=all.findIndex(k => k.toBase58()===workerAddress);
    tx.meta.preBalances=tx.meta.preBalances ?? all.map(() => 0); tx.meta.postBalances=[...tx.meta.preBalances];
    tx.meta.preBalances[index]=Number(state.balance); state.balance+=credit; tx.meta.postBalances[index]=Number(state.balance);
    transactions.set(tx.transaction.signatures[0],tx); history.unshift(listed(tx.transaction.signatures[0],tx.slot,tx.meta.err)); state.bankSlot=500;
  };
  const seed=transferFixture({ workerAddress });
  const addSeed=() => add(seed,100000000n);
  const addRewards=() => { for (const f of sources) add(f.tx,Buffer.from(bs58.decode(f.tx.meta.innerInstructions.at(-1).instructions[1].data)).readBigUInt64LE(4)); };
  const addReward=async (i,options={}) => {
    const f=await fundingFixture({ fixture: sources[i],slot: 250,...options });
    sourceSignatures.get(f.intent.sourceMint).add(f.signature);
    add(f.tx,Buffer.from(bs58.decode(f.tx.meta.innerInstructions.at(-1).instructions[1].data)).readBigUInt64LE(4));
    return f;
  };
  const finishCash=async (pageSize=100) => {
    for (let i=0;i<1000;i++) { const r=await observer.step({ workerAddress,pageSize }); if (r.status==='caught_up') return r; if (r.status==='waiting') throw new Error(r.code); }
    throw new Error('FIXTURE_CASH_STALLED');
  };
  const indexRewards=async () => {
    const indexer=createRewardIndexer({ pool: indexerPool,connection });
    for (const f of sources) {
      for (let i=0;i<10;i++) { const r=await indexer.step({ sourceMint: f.intent.sourceMint }); if (r.status==='caught_up') break; if (r.status==='waiting') throw new Error(r.code); }
      f.receiptId=(await owner.query('SELECT receipt_id FROM sol_rewards.receipts WHERE source_mint=$1 AND signature=$2',[f.intent.sourceMint,f.signature])).rows[0].receipt_id;
    }
  };
  const bind=async () => { for (const f of sources) await credits.bindReward({ receiptId: f.receiptId }); };
  const ready=async () => { addSeed(); addRewards(); await indexRewards(); await finishCash(); await bind(); await credits.recordOperatingSeed({ workerAddress,signature: seed.signature,requestId: crypto.randomUUID() }); };
  const reservation=(i=0,overrides={}) => ({ reservationId: crypto.randomUUID(),sourceMint: sources[i].intent.sourceMint,purpose: 'child',principalLamports: '7400',feeCeilingLamports: '5000',rentCeilingLamports: '2000000',...overrides });
  return { sources,wallet,workerAddress,connection,state,observer,credits,reserver,add,addSeed,addRewards,addReward,indexRewards,finishCash,bind,ready,seed,reservation };
}
