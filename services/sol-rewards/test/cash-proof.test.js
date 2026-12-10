import test from 'node:test';
import assert from 'node:assert/strict';
import bs58 from 'bs58';
import { web3 } from './launch-fixtures.js';
import { transferFixture } from './cash-fixtures.js';
import { verifyCashTransaction,verifyOperatingSeed,readCashAccount,proveCashOpening } from '../src/cash-proof.js';
import { boundedCashRpc } from '../src/cash-rpc.js';
import { MAINNET_GENESIS } from '../src/launch.js';
function fixture(version=0) {
  const worker=web3.Keypair.generate().publicKey,tx=transferFixture({ workerAddress: worker.toBase58(),amount: 10000n,version });
  const keys=tx.transaction.message.getAccountKeys(),index=keys.keySegments().flat().findIndex(k => k.equals(worker));
  tx.meta.preBalances=Array(keys.length).fill(0); tx.meta.postBalances=Array(keys.length).fill(0); tx.meta.postBalances[index]=10000;
  const connection={ getGenesisHash: async () => MAINNET_GENESIS,getTransaction: async () => tx,
    getAccountInfoAndContext: async () => ({ context: { slot: 200 },value: { owner: web3.SystemProgram.programId,data: Buffer.alloc(0),executable: false,lamports: 10000 } }),getSignaturesForAddress: async () => [] };
  const input={ workerAddress: worker.toBase58(),signature: tx.signature,slot: '150' };
  return { tx,index,input,connection };
}

test('cash and seed proofs bind actual signed transaction, worker and exact native movement',async () => {
  for (const version of [0,'legacy']) {
    const f=fixture(version),cash=await verifyCashTransaction(f.connection,f.input),seed=await verifyOperatingSeed(f.connection,f.input);
    assert.equal(cash.evidence.creditLamports,'10000'); assert.equal(seed.cashEvidenceHash,cash.evidenceHash); assert.equal(seed.evidence.method,'operator-seed/v1');
  }
});

test('bad signatures, missing history, mismatched slots and unrelated workers cannot establish cash',async () => {
  const f=fixture();
  for (const tx of [null,{ ...f.tx,slot: 151 },{ ...f.tx,version: 7 }]) await assert.rejects(verifyCashTransaction({ ...f.connection,getTransaction: async () => tx },f.input),/FINALIZED_HISTORY_UNAVAILABLE/);
  await assert.rejects(verifyCashTransaction(f.connection,{ ...f.input,workerAddress: web3.Keypair.generate().publicKey.toBase58() }),/CASH_BALANCE_HISTORY_REQUIRED/);
  f.tx.transaction.signatures[0]=bs58.encode(Buffer.alloc(64));
  await assert.rejects(verifyCashTransaction(f.connection,{ ...f.input,signature: f.tx.transaction.signatures[0] }),/INVALID_TRANSACTION_SIGNATURE/);
});

test('failed foreign transactions cannot claim income and decreased native balances cannot hide behind positive instructions',async () => {
  const f=fixture(); f.tx.meta.err={ InstructionError: [0,'Custom'] };
  await assert.rejects(verifyCashTransaction(f.connection,f.input),/UNRECONCILED_CASH_DEBIT/);
  f.tx.meta.postBalances[f.index]=0; assert.equal((await verifyCashTransaction(f.connection,f.input)).evidence.creditLamports,'0');
  f.tx.meta.err=null; f.tx.meta.preBalances[f.index]=10001; f.tx.meta.postBalances[f.index]=10000;
  await assert.rejects(verifyCashTransaction(f.connection,f.input),/UNRECONCILED_CASH_DEBIT/);
});

test('worker reassignment and seeded/nonstandard funding instructions are held even as zero-effect inner calls',async () => {
  const f=fixture(),programIdIndex=f.tx.transaction.message.compiledInstructions[0].programIdIndex;
  const data=Buffer.alloc(36); data.writeUInt32LE(1); web3.SystemProgram.programId.toBuffer().copy(data,4);
  f.tx.meta.innerInstructions=[{ index: 0,instructions: [{ programIdIndex,accounts: [f.index],data: bs58.encode(data),stackHeight: 2 }] }];
  await assert.rejects(verifyCashTransaction(f.connection,f.input),/UNRECONCILED_WORKER_INSTRUCTION/);
});

test('account reads require finalized freshness, System ownership, safe integers and mainnet identity',async () => {
  const f=fixture();
  await assert.rejects(readCashAccount(f.connection,f.input.workerAddress,201),/STALE_CASH_SNAPSHOT/);
  await assert.rejects(readCashAccount({ ...f.connection,getGenesisHash: async () => 'devnet' },f.input.workerAddress,0),/WRONG_CLUSTER/);
  for (const patch of [{ executable: true },{ data: Buffer.alloc(1) },{ owner: web3.Keypair.generate().publicKey }]) {
    const original=await f.connection.getAccountInfoAndContext();
    await assert.rejects(readCashAccount({ ...f.connection,getAccountInfoAndContext: async () => ({ ...original,value: { ...original.value,...patch } }) },f.input.workerAddress,0),/INVALID_CASH_ACCOUNT/);
  }
  const original=await f.connection.getAccountInfoAndContext();
  await assert.rejects(readCashAccount({ ...f.connection,getAccountInfoAndContext: async () => ({ ...original,value: { ...original.value,lamports: Number.MAX_SAFE_INTEGER+1 } }) },f.input.workerAddress,0),/UNSAFE_CASH_BALANCE/);
  const pda=web3.PublicKey.findProgramAddressSync([Buffer.from('cash-fixture')],web3.SystemProgram.programId)[0];
  await assert.rejects(proveCashOpening(f.connection,pda.toBase58()),/INVALID_CASH_ACCOUNT/);
});

test('read-only RPC deadlines and exceptions are bounded and never return provider credentials',async () => {
  const stuck=boundedCashRpc({ getGenesisHash: () => new Promise(() => {}) },5);
  await assert.rejects(stuck.getGenesisHash(),error => error.code==='RPC_READ_FAILED' && !error.message.includes('SECRET'));
  const broken=boundedCashRpc({ getGenesisHash: async () => { throw new Error('https://rpc?key=SECRET'); } });
  await assert.rejects(broken.getGenesisHash(),error => error.code==='RPC_READ_FAILED' && !error.message.includes('SECRET'));
});
