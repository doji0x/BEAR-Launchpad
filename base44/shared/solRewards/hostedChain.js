import { Buffer } from 'node:buffer';
import { address, atomic, canonicalJson, requireValue, sha256 } from './primitives.js';
import { createProtocolLayouts } from './chain/protocol-layouts.js';
import { createProgramPins } from './chain/program-pins.js';
import { createLockedAccounts } from './chain/locked-accounts.js';
import { createWorkerMarket } from './chain/worker-market.js';
import { createPayoutProof } from './chain/payout-proof.js';
import { createFundingProof } from './chain/funding-proof.js';
import { createPurchaseProof } from './chain/purchase-proof.js';

const MAINNET = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
const exactBalance = value => { requireValue(Number.isSafeInteger(value) && value >= 0, 'UNSAFE_RPC_BALANCE'); return BigInt(value); };

export function createHostedChain({ web3, spl, pump, pumpSwap, BN, bs58, connection, wallet }) {
  const { PublicKey, SystemProgram, ComputeBudgetProgram, TransactionMessage, VersionedTransaction, AddressLookupTableAccount, AddressLookupTableProgram } = web3;
  const { NATIVE_MINT, TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, getAssociatedTokenAddressSync } = spl;
  const key = value => new PublicKey(value), worker = wallet.publicKey;
  const layouts = createProtocolLayouts({ BN, PublicKey, pump, pumpSwap });
  const programs = createProgramPins({ PublicKey, pump });
  const { assertLockedAccounts } = createLockedAccounts({ PublicKey, spl, pump });
  const market = createWorkerMarket({ BN, PublicKey, SystemProgram, spl, pump, pumpSwap, ...layouts, ...programs });
  const payout = createPayoutProof({ PublicKey, SystemProgram, NATIVE_MINT, TOKEN_PROGRAM_ID, bs58, pump });
  const { assessCollectionFunding } = createFundingProof({ PublicKey, ComputeBudgetProgram, SystemProgram, NATIVE_MINT, TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync, pump });
  const instructionIs = (node, name, amm = false) => {
    const program = amm ? pump.getPumpAmmProgram(null) : pump.getPumpProgram(null), ix = program.idl.instructions.find(i => i.name === name);
    return Boolean(ix && node.programId === program.programId.toBase58() && node.data.subarray(0, 8).equals(Buffer.from(ix.discriminator)));
  };
  const instructionAccounts = (node, name, amm = false) => {
    const program = amm ? pump.getPumpAmmProgram(null) : pump.getPumpProgram(null), ix = program.idl.instructions.find(i => i.name === name);
    requireValue(ix && node.accounts.length >= ix.accounts.length, 'INVALID_INSTRUCTION_ACCOUNT');
    return Object.fromEntries(ix.accounts.map((a, i) => [a.name, node.accounts[i]]));
  };
  const { provePurchase } = createPurchaseProof({ PublicKey, SystemProgram, NATIVE_MINT, TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync, instructionIs, instructionAccounts });
  const mainnet = async () => requireValue(await connection.getGenesisHash() === MAINNET, 'WRONG_CLUSTER');
  const assertWallet = value => requireValue(worker.toBase58() === value, 'WORKER_WALLET_MISMATCH');

  async function capturePrograms() {
    await mainnet();
    const pins = [];
    for (const programId of programs.LOCK_PROGRAM_IDS) {
      const program = await connection.getAccountInfo(key(programId), 'finalized');
      requireValue(program?.executable && program.data.length === 36, 'INVALID_PROGRAM_ACCOUNT');
      const programDataAddress = new PublicKey(program.data.subarray(4, 36)).toBase58();
      const info = await connection.getAccountInfo(key(programDataAddress), 'finalized');
      requireValue(info && info.data.length >= 45, 'INVALID_PROGRAM_ACCOUNT');
      pins.push({ programId, programDataAddress, programDataHash: await programs.bytesHash(info.data), deploymentSlot: info.data.readBigUInt64LE(4).toString() });
    }
    await programs.verifyProgramPins(connection, pins);
    return pins;
  }

  async function verifySource(sourceMint, config, minimumSlot = 0) {
    address(sourceMint); requireValue(sourceMint.endsWith('BULL'), 'INVALID_MINT_SUFFIX');
    assertWallet(config.policy.workerAddress); await mainnet();
    const mint = key(sourceMint), sharingConfigAddress = pump.feeSharingConfigPda(mint);
    const keys = [mint, sharingConfigAddress, pump.bondingCurvePda(mint), pump.canonicalPumpPoolPdaWithQuote(mint, NATIVE_MINT)];
    const snapshot = await connection.getMultipleAccountsInfoAndContext([...keys, ...programs.programPinKeys(config.programPins)], { commitment: 'finalized', minContextSlot: minimumSlot });
    programs.assertSnapshot(snapshot, minimumSlot, 10, 'STALE_LOCK_SNAPSHOT');
    const deploymentHash = await programs.assertProgramSnapshot(config.programPins, snapshot.value.slice(4));
    const [mintInfo, configInfo, curveInfo, poolInfo] = snapshot.value;
    requireValue(mintInfo?.owner.equals(TOKEN_2022_PROGRAM_ID) && !mintInfo.executable && configInfo?.owner.equals(pump.PUMP_FEE_PROGRAM_ID) && !configInfo.executable, 'LOCK_ACCOUNT_OWNER_MISMATCH');
    const sharing = pump.PUMP_SDK.decodeSharingConfig(configInfo), curve = layouts.decodeCurveAccount(curveInfo), pool = poolInfo ? layouts.decodePoolAccount(poolInfo) : null;
    assertLockedAccounts({ mint: sourceMint, policy: config.policy, config: sharing, curve, pool, mintState: spl.unpackMint(mint, mintInfo, TOKEN_2022_PROGRAM_ID), allowZeroSupply: true });
    return { sharing, curve, pool, slot: snapshot.context.slot, deploymentHash };
  }

  async function lookupTables(addresses, slot) {
    if (!addresses.length) return [];
    const snapshot = await connection.getMultipleAccountsInfoAndContext(addresses.map(key), { commitment: 'finalized', minContextSlot: slot });
    programs.assertSnapshot(snapshot, slot, addresses.length, 'STALE_LOOKUP_SNAPSHOT');
    return snapshot.value.map((info, i) => {
      requireValue(info?.owner.equals(AddressLookupTableProgram.programId) && !info.executable, 'INVALID_LOOKUP_OWNER');
      const state = AddressLookupTableAccount.deserialize(info.data);
      requireValue(state.authority === undefined && state.deactivationSlot === 2n ** 64n - 1n && snapshot.context.slot > state.lastExtendedSlot, 'UNUSABLE_LOOKUP_TABLE');
      return new AddressLookupTableAccount({ key: key(addresses[i]), state });
    });
  }

  async function prepare(action, config, protectedLamports) {
    const policy = config.policy, locked = await verifySource(action.sourceMint, config);
    const mint = key(action.sourceMint), sharingConfigAddress = pump.feeSharingConfigPda(mint);
    const computeUnits = 600000, priorityMicroLamports = (atomic(policy.maximumPriorityFeeLamports) * 1000000n / BigInt(computeUnits)).toString();
    const instructions = [ComputeBudgetProgram.setComputeUnitLimit({ units: computeUnits }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: BigInt(priorityMicroLamports) })];
    let terms = null, rentSizes;
    if (action.purpose === 'collection') {
      const online = new pump.OnlinePumpSdk(connection);
      const preview = await online.getMinimumDistributableFee(mint, worker, { quoteMint: NATIVE_MINT, quoteTokenProgram: TOKEN_PROGRAM_ID, payer: worker });
      requireValue(preview.feesQuoteMint.equals(NATIVE_MINT), 'CURVE_POLICY_MISMATCH');
      const poolFees = atomic(locked.pool?.creatorFees?.toString() || '0');
      const estimate = preview.canDistribute || poolFees > 0n ? atomic(preview.distributableFees.toString()) + poolFees : 0n;
      if (estimate < atomic(config.minimumCollectionLamports)) return { skipped: true };
      const common = { payer: worker, mint, quoteMint: NATIVE_MINT, quoteTokenProgram: TOKEN_PROGRAM_ID };
      instructions.push(await pump.PUMP_SDK.sweepCreatorFeeInstruction({ ...common, creator: sharingConfigAddress }));
      if (locked.pool) instructions.push(await pump.PUMP_SDK.sweepPoolCreatorFeeInstruction({ ...common, coinCreator: sharingConfigAddress }), await pump.PUMP_SDK.transferCreatorFeesToPumpV2(common));
      instructions.push(await pump.PUMP_SDK.distributeCreatorFees({ mint, sharingConfig: locked.sharing, sharingConfigAddress }));
      rentSizes = [300, 300, 300, 300];
    } else {
      requireValue(action.targetMint === (action.purpose === 'official' ? policy.officialMint : action.sourceMint), 'REWARD_TARGET_MISMATCH');
      const m = await market.readWorkerMarket(connection, { targetMint: action.targetMint, workerAddress: policy.workerAddress, programPins: config.programPins, minimumSlot: locked.slot });
      terms = { ...market.quoteWorkerPurchase(m, policy, action.principal), targetMint: action.targetMint, workerAddress: policy.workerAddress,
        tokenProgram: m.program.toBase58(), decimals: m.mintState.decimals, venue: m.pool ? 'pool' : 'curve', buybackRecipient: m.buyback.toBase58(),
        feeRecipient: m.feeRecipient?.toBase58() ?? null, createBaseAta: !m.baseInfo };
      instructions.push(...await market.workerPurchaseInstructions(m, terms));
      rentSizes = [256, ...(!m.baseInfo ? [512] : []), ...(m.pool ? [165, 300] : [])];
    }
    const latest = await connection.getLatestBlockhashAndContext('finalized');
    requireValue(Number.isSafeInteger(latest.context?.slot) && latest.context.slot >= locked.slot && Number.isSafeInteger(latest.value?.lastValidBlockHeight), 'INVALID_BLOCKHASH_CONTEXT');
    const tables = await lookupTables(config.lookupAddresses, latest.context.slot);
    const tx = new VersionedTransaction(new TransactionMessage({ payerKey: worker, recentBlockhash: latest.value.blockhash, instructions }).compileToV0Message(tables));
    let size; try { size = tx.serialize().length; } catch { size = Infinity; }
    requireValue(size <= 1232, 'WORKER_LOOKUP_TABLE_REQUIRED');
    requireValue(tx.message.header.numRequiredSignatures === 1 && tx.message.staticAccountKeys[0].equals(worker), 'INVALID_WORKER_SIGNERS');
    let rentCeiling = 0n;
    for (const bytes of rentSizes) rentCeiling += exactBalance(await connection.getMinimumBalanceForRentExemption(bytes, 'finalized'));
    const feeResponse = await connection.getFeeForMessage(tx.message, { commitment: 'finalized', minContextSlot: latest.context.slot });
    const fee = exactBalance(feeResponse.value), feeCeiling = 5000n + atomic(policy.maximumPriorityFeeLamports);
    requireValue(fee > 0n && fee <= feeCeiling, 'TRANSACTION_FEE_LIMIT');
    const balance = exactBalance(await connection.getBalance(worker, { commitment: 'finalized', minContextSlot: latest.context.slot }));
    requireValue(balance >= atomic(protectedLamports) + atomic(policy.operatingFloorLamports) + feeCeiling + rentCeiling, 'OPERATING_RESERVE_REQUIRED');
    tx.sign([wallet]);
    const simulation = await connection.simulateTransaction(tx, { commitment: 'finalized', minContextSlot: latest.context.slot, sigVerify: true, replaceRecentBlockhash: false });
    requireValue(simulation.context?.slot >= latest.context.slot && simulation.value?.err === null && Number.isSafeInteger(simulation.value.unitsConsumed) && simulation.value.unitsConsumed > 0 && simulation.value.unitsConsumed <= computeUnits, 'WORKER_SIMULATION_FAILED');
    const messageBase64 = Buffer.from(tx.message.serialize()).toString('base64');
    return { signature: bs58.encode(tx.signatures[0]), signedTransaction: Buffer.from(tx.serialize()).toString('base64'), messageBase64,
      messageHash: await sha256(messageBase64), terms, feeCeiling: feeCeiling.toString(), rentCeiling: rentCeiling.toString(),
      lastValidBlockHeight: latest.value.lastValidBlockHeight, preparedSlot: simulation.context.slot,
      keys: tx.message.getAccountKeys({ addressLookupTableAccounts: tables }).keySegments().flat().map(k => k.toBase58()) };
  }

  async function broadcast(pending) {
    try { await connection.sendRawTransaction(Buffer.from(pending.signedTransaction, 'base64'), { skipPreflight: false, maxRetries: 2 }); }
    catch { /* RPC uncertainty retains the original signature and bytes. */ }
  }

  async function reconcile(pending, config) {
    assertWallet(config.policy.workerAddress); await mainnet();
    const receipt = { id: pending.id, signature: pending.signature, sourceMint: pending.sourceMint, targetMint: pending.targetMint,
      purpose: pending.purpose, day: pending.day, received: '0', qualified: '0', spent: '0', burned: '0', fee: '0', rent: '0' };
    const status = (await connection.getSignatureStatuses([pending.signature], { searchTransactionHistory: true })).value[0];
    if (!status) {
      const height = await connection.getBlockHeight('finalized');
      requireValue(Number.isSafeInteger(height) && height >= 0, 'FINALIZED_HISTORY_UNAVAILABLE');
      if (height <= pending.lastValidBlockHeight) return null;
      if ((await connection.getSignatureStatuses([pending.signature], { searchTransactionHistory: true })).value[0]) return null;
      return { ...receipt, outcome: 'expired', code: 'TRANSACTION_EXPIRED' };
    }
    if (status.confirmationStatus !== 'finalized') return null;
    const tx = await connection.getTransaction(pending.signature, { commitment: 'finalized', maxSupportedTransactionVersion: 0 });
    if (!tx?.meta) return null;
    requireValue(Object.hasOwn(tx.meta, 'err') && Object.hasOwn(status, 'err') && canonicalJson(status.err) === canonicalJson(tx.meta.err) &&
      Number.isSafeInteger(tx.slot) && status.slot === tx.slot && config.programPins.every(pin => BigInt(tx.slot) > BigInt(pin.deploymentSlot)), 'FINALIZED_HISTORY_UNAVAILABLE');
    requireValue(tx.transaction.signatures[0] === pending.signature && await sha256(Buffer.from(tx.transaction.message.serialize()).toString('base64')) === pending.messageHash && tx.slot >= pending.preparedSlot, 'SAVED_TRANSACTION_CHANGED');
    const keys = tx.transaction.message.getAccountKeys({ accountKeysFromLookups: tx.meta.loadedAddresses ?? { writable: [], readonly: [] } }).keySegments().flat().map(k => k.toBase58());
    requireValue(canonicalJson(keys) === canonicalJson(pending.keys) && keys[0] === config.policy.workerAddress, 'HISTORICAL_LOOKUP_MISMATCH');
    requireValue(tx.meta.preBalances?.length === keys.length && tx.meta.postBalances?.length === keys.length, 'BALANCE_HISTORY_REQUIRED');
    const pre = tx.meta.preBalances.map(exactBalance), post = tx.meta.postBalances.map(exactBalance), fee = exactBalance(tx.meta.fee);
    requireValue(fee > 0n && fee <= atomic(pending.feeCeiling), 'TRANSACTION_FEE_LIMIT');
    receipt.fee = fee.toString(); receipt.slot = tx.slot;
    if (tx.meta.err !== null) {
      requireValue(pre[0] - post[0] === fee && pre.every((n, i) => i === 0 || n === post[i]), 'FAILED_TRANSACTION_BALANCE_MISMATCH');
      return { ...receipt, outcome: 'failed', code: 'TRANSACTION_FAILED' };
    }
    const locked = await verifySource(pending.sourceMint, config, tx.slot);
    const nodes = payout.transactionInvocations(tx); payout.authenticateInvocationTrace(nodes, tx.meta.logMessages);
    let rent;
    if (pending.purpose === 'collection') {
      const node = nodes.filter(n => n.depth === 1 && instructionIs(n, 'distributeCreatorFees'));
      requireValue(node.length === 1, 'DISTRIBUTION_EVENT_REQUIRED');
      const intent = { sourceMint: pending.sourceMint, policyHash: await sha256(canonicalJson(config.policy)) };
      const proof = await payout.proveDistribution(node[0], { intent, policy: config.policy, signature: pending.signature, slot: String(tx.slot),
        messageHash: pending.messageHash, deploymentHash: locked.deploymentHash, config: locked.sharing });
      const [funding] = await assessCollectionFunding({ tx, nodes, intent, policy: config.policy, config: locked.sharing, distributions: [proof] });
      receipt.received = proof.evidence.workerLamports; receipt.qualified = funding.evidence.qualifiedWorkerLamports;
      receipt.held = funding.evidence.heldWorkerLamports; receipt.fundingReason = funding.evidence.reason;
      receipt.evidence = { payout: proof.evidence, funding: funding.evidence };
      rent = pre[0] - post[0] + atomic(receipt.received) - fee;
    } else {
      const purchase = provePurchase({ tx, keys, pre, post, nodes }, pending.terms, pending.principal);
      receipt.spent = purchase.principal.toString(); receipt.burned = purchase.burned.toString();
      rent = pre[0] - post[0] - purchase.principal - fee;
    }
    requireValue(rent >= 0n && rent <= atomic(pending.rentCeiling), 'TRANSACTION_RENT_LIMIT');
    return { ...receipt, rent: rent.toString(), outcome: 'succeeded' };
  }
  return { assertWallet, capturePrograms, verifySource, lookupTables, prepare, broadcast, reconcile };
}
