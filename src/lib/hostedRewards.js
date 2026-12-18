export const rewardMessages = {
  WORKER_BUSY: 'A reward run is in progress. Refresh after it finishes.',
  WORKER_WALLET_MISMATCH: 'The configured worker and WORKER_WALLET do not match.',
  OPERATING_RESERVE_REQUIRED: 'Fund the worker’s operating reserve before the next cycle.',
  LEGACY_RECONCILIATION_REQUIRED: 'Finish the pending historical transaction or burn before switching workers.',
  PAUSE_BEFORE_CONFIGURING: 'Pause automation and reconcile the saved transaction before changing settings.',
  REWARD_IDENTITY_IMMUTABLE: 'The worker, treasury and official mint cannot change after accounting starts.',
  REWARD_RECIPIENT_MISMATCH: 'This coin does not have the required 10% treasury / 90% worker recipients.',
  SHARING_ADMIN_NOT_REVOKED: 'This coin’s reward shares are not permanently locked.',
  INVALID_MINT_SUFFIX: 'Enter a mint address ending in uppercase BULL.',
  PROGRAM_DEPLOYMENT_CHANGED: 'A Pump program changed. Pause and verify the updated deployment before resuming.',
  WORKER_LOOKUP_TABLE_REQUIRED: 'This transaction needs a frozen address lookup table. Add it in reward settings.',
  WORKER_SIMULATION_FAILED: 'Solana simulation failed. No new transaction was submitted.',
  HOSTED_REWARDS_NOT_CONFIGURED: 'Save and verify the SOL reward settings first.',
  REWARD_SERVICE_UNAVAILABLE: 'Reward status is unavailable. Refresh to reconnect; saved transactions are retained.',
  SOLANA_RPC_REQUIRED: 'The backend needs its SOLANA_RPC_URL setting.',
};
export function rewardError(error) {
  const code = error?.response?.data?.code || error?.response?.data?.error || error?.message;
  return rewardMessages[code] || code || 'Unable to update rewards. Refresh to check the saved state.';
}
export function displaySol(value = '0') {
  if (!/^(0|[1-9][0-9]*)$/.test(value)) return '—';
  const n = BigInt(value), fraction = String(n % 1000000000n).padStart(9, '0').replace(/0+$/, '');
  return `${n / 1000000000n}${fraction ? `.${fraction}` : ''}`;
}
export function inputLamports(value) {
  if (!/^(0|[1-9][0-9]*)(\.[0-9]{1,9})?$/.test(value)) throw new Error('Enter SOL with at most nine decimal places.');
  const [whole, fraction = ''] = value.split('.');
  return String(BigInt(whole) * 1000000000n + BigInt(fraction.padEnd(9, '0')));
}
