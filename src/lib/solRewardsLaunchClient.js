import { canonicalJson,requireValue } from '../../base44/shared/solRewards/primitives.js';
import { validatePolicy } from '../../base44/shared/solRewards/policy.js';
import { walletIntentMessage } from '../../base44/shared/solRewards/launchIntent.js';
import { createSolLaunchReviewer } from './solRewardsLaunchReview.js';

const base64 = bytes => btoa(Array.from(bytes,byte => String.fromCharCode(byte)).join(''));
const decode = text => Uint8Array.from(atob(text),character => character.charCodeAt(0));
export function solLamports(value) {
  requireValue(typeof value === 'string' && /^(0|[1-9][0-9]*)(\.[0-9]{1,9})?$/.test(value),'Enter SOL with at most nine decimal places.');
  const [whole,fraction = ''] = value.split('.');
  const amount = BigInt(whole)*1000000000n+BigInt(fraction.padEnd(9,'0'));
  requireValue(amount <= 18446744073709551615n,'SOL amount is too large.');
  return amount.toString();
}

/** @param {{invoke: any, wallet: any, loadSdk: any, connection: any, persist: any, progress?: any}} deps */
export function createSolLaunchClient({ invoke,wallet,loadSdk,connection,persist,progress = () => {} }) {
  const assertWallet = address => {
    const current = wallet();
    requireValue(current.network === 'mainnet-beta' && current.address === address && current.provider?.publicKey?.toString() === address,'Connect the original wallet on Mainnet.');
    return current.provider;
  };
  const save = async (row,change) => { const next = { ...row,...change }; await persist(next); return next; };
  const check = async row => {
    const result = await invoke({ action: 'status',requestId: row.requestId });
    requireValue(result.requestId === row.requestId && result.walletAddress === row.walletAddress && (!row.sourceMint || result.sourceMint === row.sourceMint) &&
      (!row.policy || canonicalJson(result.policy) === canonicalJson(row.policy)) &&
      ['name','symbol','metadataUri','firstBuyLamports'].every(field => !row[field] || !result[field] || row[field] === result[field]),'Saved launch identity changed. Stop and review the original request.');
    return save(row,result);
  };
  return {
    check,
    async retire(row) { return save(row,await invoke({ action: 'retire',requestId: row.requestId })); },
    async run(initial,options) {
      let row = initial;
      assertWallet(row.walletAddress);
      if (row.phase !== 'local') {
        row = await check(row);
        if (['finalized','retired'].includes(row.phase)) return row;
        if (['signing','signed','quarantined'].includes(row.phase)) {
          progress('Recovering the saved transaction…');
          return save(row,await invoke({ action: 'resume',requestId: row.requestId }));
        }
      }
      requireValue(options.launchEnabled === true,'New launches are paused.');
      const sdk = await loadSdk();
      if (row.phase !== 'local') {
        const expected = { ...options.policyTemplate,officialMint: options.officialMint || (row.official ? row.sourceMint : null) };
        await validatePolicy(expected,{ requireReady: true });
        requireValue(canonicalJson(row.policy) === canonicalJson(expected),'Saved launch policy differs from this deployment.');
      }
      if (row.phase === 'local') {
        progress('Reserving the BULL mint…');
        const reserved = await invoke({ action: 'reserve',requestId: row.requestId,walletAddress: row.walletAddress,official: row.official });
        const expected = { ...options.policyTemplate,officialMint: row.official ? reserved.sourceMint : options.officialMint };
        await validatePolicy(expected,{ requireReady: true });
        requireValue(canonicalJson(reserved.policy) === canonicalJson(expected) && reserved.requestId === row.requestId && reserved.walletAddress === row.walletAddress,'Launch policy changed. Stop and review the deployment.');
        row = await save(row,{ ...reserved,policy: expected });
      }
      progress('Preparing wallet authorization…');
      const challenge = await invoke({ action: 'challenge',requestId: row.requestId,name: row.name,symbol: row.symbol,metadataUri: row.metadataUri,firstBuyLamports: row.firstBuyLamports });
      const intent = challenge.intent;
      requireValue(intent.requestId === row.requestId && intent.sourceMint === row.sourceMint && intent.walletAddress === row.walletAddress &&
        ['name','symbol','metadataUri'].every(field => intent[field] === row[field]) && (intent.firstBuy?.quoteLamports ?? '0') === row.firstBuyLamports &&
        intent.computeUnits === options.computeUnits && intent.priorityMicroLamports === options.priorityMicroLamports && canonicalJson(challenge.policy) === canonicalJson(row.policy),'Launch details changed before wallet authorization.');
      const message = await walletIntentMessage(intent,row.policy,challenge.challenge);
      requireValue(challenge.message === message && challenge.challenge.expiresAt > Date.now() && challenge.challenge.issuedAt <= Date.now()+30000,'Wallet authorization expired or changed.');
      progress('Approve the launch details in Phantom…');
      const authorization = await assertWallet(row.walletAddress).signMessage(new TextEncoder().encode(message),'utf8');
      assertWallet(row.walletAddress);
      requireValue(authorization.signature instanceof Uint8Array && authorization.signature.length === 64,'Wallet authorization failed.');
      const prepared = await invoke({ action: 'prepare',requestId: row.requestId,authorizationSignature: base64(authorization.signature) });
      requireValue(canonicalJson(prepared.intent) === canonicalJson(intent) && canonicalJson(prepared.policy) === canonicalJson(row.policy) && !prepared.firstBuyDeferred,'Prepared transaction differs from the approved launch.');
      const transaction = sdk.web3.VersionedTransaction.deserialize(decode(prepared.transactionBase64));
      progress('Verifying the transaction and reward lock…');
      await createSolLaunchReviewer(sdk).reviewFromRpc({ connection: await connection(sdk),transaction,intent,policy: row.policy,stage: prepared.stage,
        walletAddress: row.walletAddress,expectedMessageHash: prepared.messageHash,lastValidBlockHeight: String(prepared.lastValidBlockHeight),minimumSlot: Number(prepared.simulationSlot) });
      const messageBefore = base64(transaction.message.serialize());
      progress('Approve creation and the reward lock in Phantom…');
      const signed = await assertWallet(row.walletAddress).signTransaction(transaction);
      assertWallet(row.walletAddress);
      requireValue(base64(signed.message.serialize()) === messageBefore,'Wallet changed the approved transaction.');
      // Persist the identity before submitting. Recovery never creates a new
      // request ID or replaces an expired blockhash automatically.
      row = await save(row,{ phase: 'prepared' });
      progress('Submitting the saved transaction…');
      return save(row,await invoke({ action: 'submit',requestId: row.requestId,walletTransactionBase64: base64(signed.serialize()) }));
    },
  };
}