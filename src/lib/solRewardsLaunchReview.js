// Independent browser-side review. Call with the pinned Pump 4.1.0 SDK and the
// locally approved intent/policy; do not use a server-returned policy as approval.
// This module never signs, submits, imports backend code, or activates a route.
const treasury = '2VxQDDJc5TJr8axa3pnP1SzE6Mko3EcHUvLNrNhh7Nng';
const pumpProgram = '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P';
const feeProgram = 'pfeeUxB6jkeY1Hxd7CsFCAjcbHA9rWtchMGdZ6VojVZ';
const mainnetGenesis = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
const ensure = (ok, code) => { if (!ok) throw new Error(code); };
const canonical = value => value === null || typeof value !== 'object' ? JSON.stringify(value) : Array.isArray(value) ? `[${value.map(canonical).join(',')}]` : `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
const equal = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
const digest = async value => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))), n => n.toString(16).padStart(2, '0')).join('');
const amount = value => { ensure(typeof value === 'string' && /^(0|[1-9][0-9]{0,19})$/.test(value), 'INVALID_ATOMIC_AMOUNT'); const n = BigInt(value); ensure(n <= 18446744073709551615n, 'INVALID_ATOMIC_AMOUNT'); return n; };

export function createSolLaunchReviewer({ pump, web3, spl, BN }) {
  const { PublicKey, TransactionMessage, VersionedTransaction, ComputeBudgetProgram, AddressLookupTableAccount, AddressLookupTableProgram } = web3;
  const key = value => new PublicKey(value);
  ensure(pump.PUMP_PROGRAM_ID.toBase58() === pumpProgram && pump.PUMP_FEE_PROGRAM_ID.toBase58() === feeProgram, 'UNEXPECTED_SDK_PROGRAMS');

  async function review({ transaction, intent, policy, stage, walletAddress, lookupTables = [], expectedMessageHash }) {
    const fields = ['requestId','sourceMint','walletAddress','policyHash','name','symbol','metadataUri','firstBuy','computeUnits','priorityMicroLamports'];
    ensure(Object.keys(intent).length === fields.length && fields.every(field => Object.hasOwn(intent, field)), 'UNAPPROVED_INTENT_FIELDS');
    ensure(walletAddress === intent.walletAddress && intent.sourceMint !== walletAddress && intent.sourceMint.endsWith('BULL'), 'WRONG_LAUNCH_IDENTITY');
    ensure(policy.treasuryAddress === treasury && policy.quoteMint === spl.NATIVE_MINT.toBase58() && policy.cluster === 'mainnet-beta', 'WRONG_LAUNCH_POLICY');
    ensure(canonical(policy.creatorRewardSharesBps) === canonical({ treasury: 1000, worker: 9000 }) && canonical(policy.grossRewardAllocationBps) === canonical({ treasury: 1000, officialBuyAndBurn: 1500, originatingCoinBuyAndBurn: 7400, operations: 100 }), 'WRONG_REWARD_ALLOCATION');
    ensure(policy.workerAddress && policy.officialMint && new Set([policy.workerAddress, policy.officialMint, treasury, policy.quoteMint]).size === 4 && policy.officialMint !== '49PU6ENTpYc3zkhgCruzCSBzgVAdix5muP2oVzRGpump', 'UNCONFIGURED_REWARD_TARGET');
    key(policy.workerAddress); key(policy.officialMint);
    ensure(policy.mintSuffix === 'BULL' && policy.mintSuffixCaseSensitive === true && policy.adminOnlyLaunch === true && policy.atomicCreateAndFeeLockRequired === true && policy.sharingAdminRevocationRequired === true && policy.holderRewards === false && policy.cashback === false && policy.mayhem === false, 'WRONG_LOCK_POLICY');
    ensure(await digest(canonical(policy)) === intent.policyHash, 'POLICY_HASH_MISMATCH');
    const metadataLimits = /** @type {Array<[string, number]>} */ ([['name',32],['symbol',10],['metadataUri',200]]);
    for (const [field, maximum] of metadataLimits) ensure(typeof intent[field] === 'string' && intent[field].trim() === intent[field] && intent[field].length > 0 && !/[\u0000-\u001f\u007f]/u.test(intent[field]) && new TextEncoder().encode(intent[field]).length <= maximum, 'INVALID_METADATA');
    const uri = new URL(intent.metadataUri); ensure(uri.protocol === 'https:' && !uri.username && !uri.password && !uri.hash, 'INVALID_METADATA_URI');
    ensure(Number.isInteger(intent.computeUnits) && intent.computeUnits >= 200000 && intent.computeUnits <= 1400000, 'INVALID_COMPUTE_LIMIT');
    ensure((BigInt(intent.computeUnits) * amount(intent.priorityMicroLamports) + 999999n) / 1000000n <= amount(policy.maximumPriorityFeeLamports), 'PRIORITY_FEE_EXCEEDED');
    ensure(['create_lock','create_lock_buy'].includes(stage) && (stage !== 'create_lock_buy' || intent.firstBuy), 'INVALID_LAUNCH_STAGE');
    if (intent.firstBuy) ensure(amount(intent.firstBuy.quoteLamports) > 0n && amount(intent.firstBuy.quoteLamports) <= amount(policy.maximumCycleSpendLamports) && amount(intent.firstBuy.minimumTokens) > 0n, 'FIRST_BUY_CAP_EXCEEDED');
    ensure(transaction.version === 0 && transaction.serialize().length <= 1232 && transaction.message.header.numRequiredSignatures === 2 && transaction.message.header.numReadonlySignedAccounts === 0 && transaction.signatures.length === 2 && transaction.message.staticAccountKeys[0].equals(key(walletAddress)) && transaction.message.staticAccountKeys[1].equals(key(intent.sourceMint)), 'INVALID_LAUNCH_TRANSACTION');
    ensure(lookupTables.length <= 4 && lookupTables.every(t => t.state.authority === undefined && t.state.deactivationSlot === 18446744073709551615n), 'UNSAFE_LOOKUP_TABLE');
    const mint = key(intent.sourceMint), user = key(walletAddress);
    const instructions = [ComputeBudgetProgram.setComputeUnitLimit({ units: intent.computeUnits }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: amount(intent.priorityMicroLamports) }),
      await pump.PUMP_SDK.createV2Instruction({ mint, user, creator: user, name: intent.name, symbol: intent.symbol, uri: intent.metadataUri, mayhemMode: false, cashback: false, holderReward: false, quoteMint: spl.NATIVE_MINT, quoteTokenProgram: spl.TOKEN_PROGRAM_ID }),
      await pump.PUMP_SDK.createFeeSharingConfig({ mint, creator: user, pool: null }),
      await pump.PUMP_SDK.updateFeeSharesV2({ authority: user, mint, currentShareholders: [user], newShareholders: [{ address: key(treasury), shareBps: 1000 }, { address: key(policy.workerAddress), shareBps: 9000 }], quoteMint: spl.NATIVE_MINT, quoteTokenProgram: spl.TOKEN_PROGRAM_ID, bondingCurveComplete: false })];
    if (stage === 'create_lock_buy') {
      const b = intent.firstBuy;
      instructions.push(spl.createAssociatedTokenAccountIdempotentInstruction(user, spl.getAssociatedTokenAddressSync(mint, user, false, spl.TOKEN_2022_PROGRAM_ID), user, mint, spl.TOKEN_2022_PROGRAM_ID));
      instructions.push(await pump.PUMP_SDK.getBuyV2InstructionRaw({ mint, user, creator: pump.feeSharingConfigPda(mint), tokenProgram: spl.TOKEN_2022_PROGRAM_ID, quoteMint: spl.NATIVE_MINT, quoteTokenProgram: spl.TOKEN_PROGRAM_ID, amount: new BN(b.minimumTokens), quoteAmount: new BN(b.quoteLamports), feeRecipient: key(b.feeRecipient), buybackFeeRecipient: key(b.buybackFeeRecipient) }));
    }
    const expected = new VersionedTransaction(new TransactionMessage({ payerKey: user, recentBlockhash: transaction.message.recentBlockhash, instructions }).compileToV0Message(lookupTables));
    ensure(expected.serialize().length <= 1232 && equal(expected.message.serialize(), transaction.message.serialize()), 'UNAPPROVED_LAUNCH_MESSAGE');
    // Matches the service's explicitly documented SHA-256(base64(message)) encoding.
    const messageHash = await digest(btoa(Array.from(transaction.message.serialize(), b => String.fromCharCode(b)).join('')));
    ensure(/^[a-f0-9]{64}$/.test(expectedMessageHash) && messageHash === expectedMessageHash, 'MESSAGE_HASH_MISMATCH');
    return { messageHash, policyHash: intent.policyHash, stage, firstBuyDeferred: stage === 'create_lock' && intent.firstBuy !== null };
  }

  /** @param {{connection: any, lastValidBlockHeight: string, minimumSlot: number, transaction: any, intent: any, policy: any, stage: string, walletAddress: string, expectedMessageHash: string}} options */
  async function reviewFromRpc({ connection, lastValidBlockHeight, minimumSlot, ...input }) {
    ensure(await connection.getGenesisHash() === mainnetGenesis, 'WRONG_CLUSTER');
    ensure(typeof lastValidBlockHeight === 'string' && /^[1-9][0-9]{0,19}$/.test(lastValidBlockHeight), 'INVALID_EXPIRY');
    ensure(BigInt(await connection.getBlockHeight('finalized')) <= BigInt(lastValidBlockHeight), 'LAUNCH_APPROVAL_EXPIRED');
    ensure(Number.isSafeInteger(minimumSlot) && minimumSlot > 0, 'INVALID_SNAPSHOT_SLOT');
    const lookupKeys = input.transaction.message.addressTableLookups.map(item => item.accountKey);
    ensure(lookupKeys.length <= 4 && new Set(lookupKeys.map(k => k.toBase58())).size === lookupKeys.length, 'INVALID_LOOKUP_TABLES');
    let lookupTables = [];
    if (lookupKeys.length) {
      const snapshot = await connection.getMultipleAccountsInfoAndContext(lookupKeys, { commitment: 'finalized', minContextSlot: minimumSlot });
      ensure(Number.isSafeInteger(snapshot.context?.slot) && snapshot.context.slot >= minimumSlot && snapshot.value?.length === lookupKeys.length, 'STALE_LOOKUP_SNAPSHOT');
      lookupTables = snapshot.value.map((info, i) => {
        ensure(info?.owner.equals(AddressLookupTableProgram.programId) && !info.executable, 'INVALID_LOOKUP_OWNER');
        const state = AddressLookupTableAccount.deserialize(info.data);
        ensure(state.authority === undefined && state.deactivationSlot === 18446744073709551615n && snapshot.context.slot > state.lastExtendedSlot, 'UNUSABLE_LOOKUP_TABLE');
        return new AddressLookupTableAccount({ key: lookupKeys[i], state });
      });
    }
    return review({ ...input, lookupTables });
  }
  return { review, reviewFromRpc };
}
