export const createClientFromRequest = () => globalThis.launchAuthFixture;
const forbidden = () => { throw new Error('PRIVILEGED_SIDE_EFFECT_BEFORE_AUTH'); };
export const secrets = { get: forbidden };
export class PublicKey { constructor(value) { this.value = value; } }
export default class BN {}
export const Connection = forbidden, TransactionMessage = forbidden, VersionedTransaction = forbidden,
  ComputeBudgetProgram = {}, OnlinePumpSdk = forbidden, PUMP_SDK = {}, Platform = {},
  getBuyTokenAmountFromSolAmount = forbidden, compileLaunchTransaction = forbidden,
  TransactionTooLargeError = Error, readLaunchLookupTable = forbidden, publicLaunchTableLabel = '',
  atomicAmount = forbidden, bondingCurvePda = forbidden, feeSharingConfigPda = forbidden, socialFeePda = forbidden,
  assertMainnet = forbidden, rpcRequest = forbidden, isLaunched = forbidden, authorizeLaunch = forbidden,
  resolveLaunchSource = forbidden, parseRecipients = forbidden, supportedPairOptions = forbidden,
  resolveSupportedPair = forbidden, tokenBalance = forbidden, checkPublicLaunch = forbidden,
  publicAttempt = forbidden, verifySignedMessage = forbidden;

export const settleAttempt = forbidden, confirmAtomicV1Launch = forbidden, requestPattern = /^[0-9a-f-]{36}$/i;
