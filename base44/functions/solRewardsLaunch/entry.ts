import { createClientFromRequest } from 'npm:@base44/sdk@0.8.65';
import { secrets } from 'base44:runtime';
import { requireAdmin } from '../../shared/solRewards/admin.js';
import { address, signature, exactKeys } from '../../shared/solRewards/primitives.js';
import { solanaRpc } from '../../shared/solanaServices.ts';
import { onMainnet, readiness } from '../../shared/solRewards/hostedChecks.js';

export default async function(req: Request) {
  const {response} = await requireAdmin(createClientFromRequest(req),{route:'solRewardsLaunch'});
  if (response) return response;
  if (req.method !== 'POST') return Response.json({error:'POST required'},{status:405});
  const body = await req.json().catch(()=>null);
  const invalid = () => Response.json({error:'Invalid launch request.'},{status:400});
  if (typeof body?.action !== 'string') return invalid();
  try {
    if (body.action === 'options') exactKeys(body,['action']);
    else if (body.action === 'history') { exactKeys(body,['action','walletAddress']); address(body.walletAddress); }
    else if (body.action === 'inspectSignature') { exactKeys(body,['action','signature']); signature(body.signature); }
    else return Response.json({code:'HOSTED_LAUNCH_PAUSED',error:'Original signing records required. Keep the saved attempt.'},{status:409});
  } catch { return invalid(); }
  if (body.action === 'history') return Response.json({historyVerified:false,hosted:true});
  if (body.action === 'options') return Response.json(await readiness(secrets.get('WORKER_WALLET')));
  try {
    if (!await onMainnet()) throw new Error();
    const {value} = await solanaRpc('getSignatureStatuses',[[body.signature],{searchTransactionHistory:true}]);
    const tx = value[0];
    const observation = !tx ? 'Solana has no status for this signature.' : tx.err ? 'Solana reports a transaction error.' : tx.confirmationStatus === 'finalized' ? 'Solana finalized this transaction.' : 'Solana has not finalized this transaction.';
    return Response.json({signature:body.signature,observation,rewardLockVerified:false});
  } catch { return Response.json({code:'CHAIN_CHECK_FAILED'},{status:503}); }
}