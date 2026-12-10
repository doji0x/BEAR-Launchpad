import bs58 from 'bs58';
import { VersionedTransaction } from '@solana/web3.js';
import { atomic, canonicalJson, requireValue, sha256, signature as validSignature } from '../../../base44/shared/solRewards/primitives.js';
import { MAINNET_GENESIS, verifyTransactionSignatures } from './launch.js';
import { authenticateInvocationTrace, transactionInvocations } from './reward-proof.js';
import { pump } from './pump-adapter.js';

export async function finalizedTransaction(connection, signature, slot) {
  validSignature(signature); if (slot !== undefined) atomic(slot,{ positive: true });
  requireValue(await connection.getGenesisHash() === MAINNET_GENESIS,'WRONG_CLUSTER');
  const tx=await connection.getTransaction(signature,{ commitment: 'finalized',maxSupportedTransactionVersion: 0 });
  requireValue(tx?.meta && Object.hasOwn(tx.meta,'err') && (tx.meta.err===null||typeof tx.meta.err==='object'||typeof tx.meta.err==='string'&&tx.meta.err.length<=256) && [0,'legacy'].includes(tx.version) && Number.isSafeInteger(tx.slot) && tx.slot>0 &&
    (slot===undefined || tx.slot.toString()===slot) && tx.transaction.signatures[0]===signature,'FINALIZED_HISTORY_UNAVAILABLE');
  const signed=new VersionedTransaction(tx.transaction.message);
  signed.signatures=tx.transaction.signatures.map(value => bs58.decode(value)); await verifyTransactionSignatures(signed);
  const keys=signed.message.getAccountKeys({ accountKeysFromLookups: tx.meta.loadedAddresses ?? { writable: [],readonly: [] } }).keySegments().flat();
  requireValue(tx.meta.preBalances?.length===keys.length && tx.meta.postBalances?.length===keys.length,'CASH_BALANCE_HISTORY_REQUIRED');
  const native=value => { requireValue(Number.isSafeInteger(value)&&value>=0,'UNSAFE_CASH_BALANCE'); return BigInt(value); };
  const pre=tx.meta.preBalances.map(native),post=tx.meta.postBalances.map(native);
  const nodes=tx.meta.err===null ? transactionInvocations(tx) : [];
  if(nodes.length) authenticateInvocationTrace(nodes,tx.meta.logMessages);
  return { tx,signed,keys: keys.map(k=>k.toBase58()),pre,post,nodes,messageHash: await sha256(Buffer.from(signed.message.serialize()).toString('base64')) };
}

// Canonical, complete pinned layouts only. Never pad an event or accept an
// unknown trailing extension as the reviewed historical event version.
export function authenticatedEvent(node,name,amm=false,{allowMissing=false}={}) {
  const program=amm ? pump.getPumpAmmProgram(null) : pump.getPumpProgram(null);
  const definition=program.idl.events.find(e=>e.name===name); requireValue(definition,'UNSUPPORTED_EVENT_LAYOUT');
  const prefix=Buffer.concat([Buffer.from('e445a52e51cb9a1d','hex'),Buffer.from(definition.discriminator)]);
  const events=node.children.filter(n=>n.programId===node.programId && n.data.subarray(0,16).equals(prefix));
  if(!events.length && allowMissing) return null;
  requireValue(events.length===1,'AUTHENTICATED_EVENT_REQUIRED');
  const event=events[0],authority=amm ? pump.PUMP_AMM_EVENT_AUTHORITY_PDA : pump.PUMP_EVENT_AUTHORITY_PDA;
  requireValue(node.committed && event.committed && event.children.length===0 && canonicalJson(event.accounts)===canonicalJson([authority.toBase58()]),'UNAUTHENTICATED_EVENT');
  let value; try { value=program.coder.types.decode(name,event.data.subarray(16)); } catch { requireValue(false,'UNSUPPORTED_EVENT_LAYOUT'); }
  requireValue(program.coder.types.encode(name,value).equals(event.data.subarray(16)),'UNSUPPORTED_EVENT_LAYOUT');
  return { value,path: event.path,dataBase64: event.data.toString('base64') };
}

export const instructionIs = (node,name,amm=false) => {
  const program=amm ? pump.getPumpAmmProgram(null) : pump.getPumpProgram(null);
  const ix=program.idl.instructions.find(i=>i.name===name);
  return Boolean(ix && node.programId===program.programId.toBase58() && node.data.subarray(0,8).equals(Buffer.from(ix.discriminator)));
};
export function instructionAccounts(node,name,amm=false) {
  const program=amm ? pump.getPumpAmmProgram(null) : pump.getPumpProgram(null),ix=program.idl.instructions.find(i=>i.name===name);
  requireValue(ix && node.accounts.length>=ix.accounts.length,'INVALID_INSTRUCTION_ACCOUNT');
  return Object.fromEntries(ix.accounts.map((a,i)=>[a.name,node.accounts[i]]));
}
