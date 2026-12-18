import { requireValue } from '../primitives.js';
export function createLockedAccounts({ PublicKey, spl, pump }) {
const key = value => new PublicKey(value);
function assertLockedAccounts({ mint, policy, config, curve, mintState, pool = null, allowZeroSupply = false }) {
  const configKey = pump.feeSharingConfigPda(key(mint));
  requireValue(config.mint.equals(key(mint)) && config.version === 2 && config.adminRevoked === true && config.status && Object.keys(config.status).length === 1 && Object.hasOwn(config.status, 'active'), 'SHARING_ADMIN_NOT_REVOKED');
  requireValue(config.shareholders.length === 2 && config.shareholders[0].address.equals(key(policy.treasuryAddress)) && config.shareholders[0].shareBps === 1000 && config.shareholders[1].address.equals(key(policy.workerAddress)) && config.shareholders[1].shareBps === 9000, 'REWARD_RECIPIENT_MISMATCH');
  requireValue(curve.creator.equals(configKey) && [PublicKey.default, spl.NATIVE_MINT].some(k => curve.quoteMint.equals(k)) && curve.depth === 0 && curve.isHolderReward === false && curve.isMayhemMode === false && curve.isCashbackCoin === false, 'CURVE_POLICY_MISMATCH');
  requireValue(mintState.isInitialized && mintState.decimals === 6 && mintState.mintAuthority === null && mintState.freezeAuthority === null && mintState.supply >= 0n && (allowZeroSupply === true || mintState.supply > 0n) && mintState.supply <= BigInt(curve.tokenTotalSupply.toString()), 'INVALID_MINT_AUTHORITY_OR_SUPPLY');
  if (pool) {
    requireValue(curve.complete && pool.baseMint.equals(key(mint)) && pool.quoteMint.equals(spl.NATIVE_MINT) && pool.coinCreator.equals(configKey) && pool.isHolderReward === false && pool.isMayhemMode === false && pool.isCashbackCoin === false, 'POOL_POLICY_MISMATCH');
  } else requireValue(!curve.complete, 'MIGRATION_IN_PROGRESS');
}

return { assertLockedAccounts };
}
