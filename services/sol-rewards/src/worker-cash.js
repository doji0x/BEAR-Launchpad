import { PublicKey } from '@solana/web3.js';
import { requireValue } from '../../../base44/shared/solRewards/primitives.js';
import { cashRow } from './cash-common.js';
import { readCashAccount } from './cash-proof.js';

export async function checkWorkerCashFresh(pool,connection,workerAddress,minimumSlot) {
  const worker=await cashRow(pool,workerAddress);
  requireValue(worker?.phase==='reading'&&worker.scan_id===null,'CASH_HISTORY_PENDING');
  const slot=Math.max(minimumSlot,Number(worker.checkpoint_slot));requireValue(Number.isSafeInteger(slot),'INVALID_CASH_SLOT');
  async function head(at){const page=await connection.getSignaturesForAddress(new PublicKey(workerAddress),{limit:1,minContextSlot:at},'finalized');
    requireValue(Array.isArray(page)&&page.length===(worker.checkpoint_signature?1:0)&&(!page.length||page[0].signature===worker.checkpoint_signature&&String(page[0].slot)===worker.checkpoint_slot&&page[0].confirmationStatus==='finalized'),'CASH_HISTORY_STALE');}
  await head(slot);const cash=await readCashAccount(connection,workerAddress,slot);await head(Number(cash.slot));
  requireValue(cash.balanceLamports===worker.balance_lamports,'CASH_BALANCE_MISMATCH');return worker;
}
