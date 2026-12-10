// Encoded RPC fixtures, not captured executions. No deployed-program evidence.
import bs58 from 'bs58';
import { pump } from '../src/pump-adapter.js';
import { transactionInvocations } from '../src/reward-proof.js';
import { launchFixture, lockSnapshot, lookupTable, key, blockhash, web3, spl, BN } from './launch-fixtures.js';
import { publicKey } from './fixtures.js';

export async function rewardFixture({ fixture, version = 0, nested = false, v2 = false, amount = 9000n, treasury = 1000n,
  slot = 200, useLookup = false, donation = false, repetitions = 1 } = {}) {
  const f = fixture ?? await launchFixture(), snapshot = await lockSnapshot(f), config = snapshot.objects.config;
  const payer = web3.Keypair.generate(), mint = key(f.intent.sourceMint), configKey = pump.feeSharingConfigPda(mint), vault = pump.creatorVaultPda(configKey);
  const ix = v2 ? await pump.PUMP_SDK.distributeCreatorFeesV2({ mint, sharingConfig: config, sharingConfigAddress: configKey, quoteMint: spl.NATIVE_MINT, quoteTokenProgram: spl.TOKEN_PROGRAM_ID, payer: payer.publicKey, shouldInitializeAta: true }) :
    await pump.PUMP_SDK.distributeCreatorFees({ mint, sharingConfig: config, sharingConfigAddress: configKey });
  const eventData = Buffer.concat([Buffer.from('e445a52e51cb9a1da537817004b3ca28','hex'), pump.getPumpProgram(null).coder.types.encode('distributeCreatorFeesEvent', {
    timestamp: new BN(1), mint, bondingCurve: pump.bondingCurvePda(mint), sharingConfig: configKey, admin: config.admin,
    shareholders: config.shareholders, distributed: new BN((amount+treasury).toString()), quoteMint: spl.NATIVE_MINT,
  })]);
  const payments = [web3.SystemProgram.transfer({ fromPubkey: vault, toPubkey: key(f.policy.treasuryAddress), lamports: treasury }),
    web3.SystemProgram.transfer({ fromPubkey: vault, toPubkey: key(f.policy.workerAddress), lamports: amount }),
    new web3.TransactionInstruction({ programId: pump.PUMP_PROGRAM_ID, keys: [{ pubkey: pump.PUMP_EVENT_AUTHORITY_PDA, isSigner: false, isWritable: false }], data: eventData })];
  const outer = nested ? new web3.TransactionInstruction({ programId: key(publicKey('wrapper')), keys: [...ix.keys,{ pubkey: pump.PUMP_PROGRAM_ID,isSigner: false,isWritable: false }], data: Buffer.from([1]) }) : ix;
  const instructions = [web3.ComputeBudgetProgram.setComputeUnitLimit({ units: 600000 }), ...Array.from({ length: repetitions }, () => outer)];
  if (donation) instructions.push(web3.SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: key(f.policy.workerAddress), lamports: 20000000n }));
  const tables = useLookup ? [lookupTable([...new Set(instructions.flatMap(i => i.keys.filter(k => !k.isSigner).map(k => k.pubkey.toBase58())))])] : [];
  const tm = new web3.TransactionMessage({ payerKey: payer.publicKey, instructions, recentBlockhash: blockhash });
  const message = version === 'legacy' ? tm.compileToLegacyMessage() : tm.compileToV0Message(tables);
  const signed = new web3.VersionedTransaction(message); signed.sign([payer]);
  const keys = message.getAccountKeys({ addressLookupTableAccounts: tables });
  const allKeys = keys.keySegments().flat().map(k => k.toBase58());
  const compile = (instruction, depth) => ({ programIdIndex: allKeys.indexOf(instruction.programId.toBase58()),
    accounts: instruction.keys.map(k => allKeys.indexOf(k.pubkey.toBase58())), data: bs58.encode(instruction.data), stackHeight: depth });
  const inner = [...(nested ? [compile(ix,2)] : []), ...payments.map(p => compile(p,nested ? 3 : 2))];
  const tx = { slot, version, transaction: { message, signatures: signed.signatures.map(s => bs58.encode(s)) },
    meta: { err: null, innerInstructions: Array.from({ length: repetitions }, (_, i) => ({ index: i+1, instructions: structuredClone(inner) })),
      loadedAddresses: keys.accountKeysFromLookups ?? { writable: [], readonly: [] }, logMessages: [] } };
  const refreshLogs = (failedPaths = []) => {
    const nodes = transactionInvocations(tx), lines = [];
    function walk(n) {
      lines.push(`Program ${n.programId} invoke [${n.depth}]`);
      n.children.forEach(walk);
      lines.push(`Program ${n.programId} ${failedPaths.includes(n.path) ? 'failed: custom program error: 0x1' : 'success'}`);
    }
    nodes.filter(n => !n.parent).forEach(walk); tx.meta.logMessages = lines;
  };
  refreshLogs();
  const signature = tx.transaction.signatures[0];
  const connection = { ...snapshot.connection, getTransaction: async () => tx,
    getMultipleAccountsInfoAndContext: async keys => { const r = await snapshot.connection.getMultipleAccountsInfoAndContext(keys); return { ...r, context: { slot: 500 } }; } };
  return { ...f, snapshot, tx, signature, connection, refreshLogs, eventData, programs: snapshot.pins,
    args: { connection, intent: f.intent, policy: f.policy, programPins: snapshot.pins, launchSignature: '1'.repeat(64), launchSlot: '100', signature, expectedSlot: slot.toString() } };
}
