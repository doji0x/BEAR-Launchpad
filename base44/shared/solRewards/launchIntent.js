import { address, atomic, canonicalJson, exactKeys, freezeDeep, hashValue, MAX_U64, requireValue, sha256, uuid } from './primitives.js';
import { validatePolicy } from './policy.js';

export async function validateLaunchIntent(input, policy) {
  exactKeys(input, ['requestId', 'sourceMint', 'walletAddress', 'policyHash', 'name', 'symbol', 'metadataUri', 'firstBuy', 'computeUnits', 'priorityMicroLamports']);
  uuid(input.requestId); address(input.sourceMint); address(input.walletAddress); hashValue(input.policyHash);
  const checked = await validatePolicy(policy, { requireReady: true });
  requireValue(input.policyHash === checked.policyHash, 'POLICY_MISMATCH');
  requireValue(input.sourceMint.endsWith('BULL') && input.sourceMint !== input.walletAddress, 'INVALID_MINT_SUFFIX');
  const metadataLimits = /** @type {Array<[string,number]>} */ ([['name',32],['symbol',10],['metadataUri',200]]);
  for (const [field, maximum] of metadataLimits) {
    const text = input[field];
    requireValue(typeof text === 'string' && text.trim() === text && text.length > 0 && !/[\u0000-\u001f\u007f]/u.test(text) && new TextEncoder().encode(text).length <= maximum, 'INVALID_METADATA');
  }
  let uri;
  try { uri = new URL(input.metadataUri); } catch { requireValue(false, 'INVALID_METADATA_URI'); }
  requireValue(uri.protocol === 'https:' && !uri.username && !uri.password && !uri.hash, 'INVALID_METADATA_URI');
  requireValue(Number.isInteger(input.computeUnits) && input.computeUnits >= 200000 && input.computeUnits <= 1400000, 'INVALID_COMPUTE_LIMIT');
  const price = atomic(input.priorityMicroLamports, { max: MAX_U64 });
  requireValue((BigInt(input.computeUnits) * price + 999999n) / 1000000n <= BigInt(policy.maximumPriorityFeeLamports), 'PRIORITY_FEE_EXCEEDED');
  if (input.firstBuy !== null) {
    exactKeys(input.firstBuy, ['quoteLamports', 'minimumTokens', 'feeRecipient', 'buybackFeeRecipient']);
    const amount = atomic(input.firstBuy.quoteLamports, { positive: true, max: MAX_U64 });
    atomic(input.firstBuy.minimumTokens, { positive: true, max: MAX_U64 });
    requireValue(amount <= BigInt(policy.maximumCycleSpendLamports), 'FIRST_BUY_CAP_EXCEEDED');
    address(input.firstBuy.feeRecipient); address(input.firstBuy.buybackFeeRecipient);
  }
  const intent = structuredClone(input);
  return freezeDeep({ intent, intentHash: await sha256(canonicalJson(intent)), policyHash: checked.policyHash });
}

// Signed by the connected launch wallet, never by the mint or worker key.
export async function walletIntentMessage(intent, policy, challenge) {
  const validated = await validateLaunchIntent(intent, policy);
  exactKeys(challenge, ['challengeId', 'actorRef', 'issuedAt', 'expiresAt']);
  uuid(challenge.challengeId); hashValue(challenge.actorRef);
  requireValue(Number.isSafeInteger(challenge.issuedAt) && Number.isSafeInteger(challenge.expiresAt) && challenge.issuedAt >= 0 && challenge.expiresAt > challenge.issuedAt && challenge.expiresAt - challenge.issuedAt <= 300000, 'INVALID_CHALLENGE');
  return `The Bull Pad: authorize SOL launch\n${canonicalJson({ domain: 'bullpad-sol-launch-v1', cluster: 'mainnet-beta', ...challenge, intentHash: validated.intentHash, policyHash: validated.policyHash, walletAddress: intent.walletAddress, sourceMint: intent.sourceMint })}`;
}
