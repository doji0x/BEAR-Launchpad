import { address, atomic, exactKeys, requireValue, uuid } from './primitives.js';

const fields = {
  options: [], history: ['walletAddress'], reserve: ['requestId','walletAddress','official'],
  challenge: ['requestId','name','symbol','metadataUri','firstBuyLamports'],
  prepare: ['requestId','authorizationSignature'],
  submit: ['requestId','walletTransactionBase64'],
  status: ['requestId'], resume: ['requestId'], retire: ['requestId'],
};
export function validateLaunchRequest(input) {
  requireValue(input && Object.hasOwn(fields,input.action),'INVALID_LAUNCH_ACTION');
  exactKeys(input,['action',...fields[input.action]]);
  if (!['options','history'].includes(input.action)) uuid(input.requestId);
  if (input.action === 'history') address(input.walletAddress);
  if (input.action === 'reserve') { address(input.walletAddress); requireValue(typeof input.official === 'boolean','INVALID_BOOTSTRAP_MODE'); }
  if (input.action === 'challenge') {
    for (const [field,max] of [['name',32],['symbol',10],['metadataUri',200]]) requireValue(typeof input[field] === 'string' && input[field].trim() === input[field] && input[field].length > 0 && new TextEncoder().encode(input[field]).length <= max && !/[\u0000-\u001f\u007f]/u.test(input[field]),'INVALID_METADATA');
    let uri; try { uri = new URL(input.metadataUri); } catch { requireValue(false,'INVALID_METADATA_URI'); }
    requireValue(uri.protocol === 'https:' && !uri.username && !uri.password && !uri.hash,'INVALID_METADATA_URI');
    atomic(input.firstBuyLamports);
  }
  if (input.action === 'prepare') requireValue(typeof input.authorizationSignature === 'string' && /^[A-Za-z0-9+/]{86}==$/.test(input.authorizationSignature),'INVALID_WALLET_AUTHORIZATION');
  if (input.action === 'submit') requireValue(typeof input.walletTransactionBase64 === 'string' && input.walletTransactionBase64.length <= 1644 && /^[A-Za-z0-9+/]+={0,2}$/.test(input.walletTransactionBase64),'INVALID_LAUNCH_TRANSACTION');
  return input;
}

// These are bounded public reasons, never arbitrary RPC/database/provider text.
export const launchPublicCodes = new Set([
  'INVALID_LAUNCH_ACTION','INVALID_FIELDS','INVALID_ID','INVALID_BASE58','INVALID_BOOTSTRAP_MODE',
  'INVALID_METADATA','INVALID_METADATA_URI','INVALID_ATOMIC_AMOUNT','INVALID_WALLET_AUTHORIZATION','INVALID_LAUNCH_TRANSACTION',
  'LAUNCH_DISABLED','LAUNCH_SIGNING_DISABLED','LAUNCH_BROADCAST_DISABLED','LAUNCH_GATEWAY_UNAVAILABLE',
  'BULL_INVENTORY_EMPTY','MINT_RESERVATION_LIMIT','MINT_RESERVATION_NOT_FOUND','MINT_RESERVATION_CONFLICT',
  'MINT_RESERVATION_EXPIRED','MINT_RESERVATION_MISMATCH','MINT_RETIREMENT_NOT_AVAILABLE',
  'OFFICIAL_LAUNCH_IN_PROGRESS','OFFICIAL_LAUNCH_NOT_FINALIZED','DEPLOYMENT_POLICY_CHANGED',
  'LAUNCH_CHALLENGE_CONFLICT','LAUNCH_CHALLENGE_EXPIRED','LAUNCH_APPROVAL_EXPIRED','LAUNCH_APPROVAL_CONFLICT',
  'FIRST_BUY_CAP_EXCEEDED','FIRST_BUY_UNAVAILABLE','FIRST_BUY_REQUIRES_SEPARATE_APPROVAL',
  'SIGNED_MINT_RECONCILIATION_REQUIRED','WRONG_CLUSTER','LAUNCH_SIMULATION_FAILED','MINT_ALREADY_OCCUPIED',
]);
