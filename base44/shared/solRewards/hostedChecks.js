import bs58 from 'npm:bs58@6.0.0';
import nacl from 'npm:tweetnacl@1.0.3';
import { draftPolicy, TREASURY, validatePolicy } from './policy.js';

import { solanaRpc } from '../solanaServices.ts';
export async function onMainnet() {
  return await solanaRpc('getGenesisHash',[]) === '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
}
function rewardAddress(encoded) {
  let bytes,values,pair;
  try {
    const text = encoded?.trim();
    if (!text || text.length > 1024) return null;
    if (text.startsWith('[')) {
      values = JSON.parse(text);
      if (!Array.isArray(values) || values.length !== 64 || !values.every(v=>Number.isInteger(v)&&v>=0&&v<=255)) return null;
      bytes = Uint8Array.from(values);
    } else bytes = bs58.decode(text);
    if (bytes.length !== 64) return null;
    pair = nacl.sign.keyPair.fromSeed(bytes.subarray(0,32));
    return nacl.verify(pair.secretKey,bytes) ? bs58.encode(pair.publicKey) : null;
  } catch { return null; }
  finally { bytes?.fill(0); pair?.secretKey.fill(0); if (Array.isArray(values)) values.fill(0); }
}
export async function readiness(worker) {
  const policy = draftPolicy();
  policy.workerAddress = rewardAddress(worker);
  let walletLabel = policy.workerAddress ? 'Reward wallet key' : 'Reward wallet needs a valid key';
  const validated = await validatePolicy(policy).catch(error=>{
    walletLabel = policy.workerAddress === TREASURY ? 'Worker and treasury resolve to the same address' : error.code === 'INVALID_WORKER' ? 'Invalid reward worker address' : 'Reward policy validation';
    return null;
  });
  let networkLabel = 'Solana mainnet connection';
  const mainnet = await onMainnet().catch(error=>{
    networkLabel = error.message.includes('rejected') ? 'Solana provider rejected the request' : 'Solana provider unavailable';
    return false;
  });
  return {
    hosted:true,launchEnabled:false,officialReady:false,policyTemplate:validated?.policy,
    reason:policy.workerAddress === TREASURY
      ? 'The 10% treasury and 90% buy-and-burn worker must be different wallets. They currently resolve to the same address. No transaction will be sent.'
      : 'Base44 needs a dedicated BULL mint key and a protected record of each signing attempt. The previous server’s records have not been imported. No transaction will be sent.',
    checks:[
      {label:networkLabel,ok:mainnet},
      {label:walletLabel,ok:Boolean(validated && policy.workerAddress)},
      {label:'Approved spending limits',ok:Boolean(validated && validated.missing.every(k=>['officialMint','workerAddress'].includes(k)))},
      {label:'BULL mint and duplicate protection',ok:false},
      {label:'Pump program and reward lock checks',ok:false}
    ]
  };
}