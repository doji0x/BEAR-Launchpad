import { canonicalJson, requireValue } from '../primitives.js';
export function createPurchaseProof({ PublicKey, SystemProgram, TOKEN_PROGRAM_ID, NATIVE_MINT, getAssociatedTokenAddressSync, instructionIs, instructionAccounts }) {
const descendant=(n,parent)=>n.parent===parent||Boolean(n.parent&&descendant(n.parent,parent));
function tokenTransfer(n,program,mint,decimals) {
  if(!n.committed||n.programId!==program)return null;
  if(n.data.length===9&&n.data[0]===3&&n.accounts.length===3)return {from:n.accounts[0],to:n.accounts[1],authority:n.accounts[2],amount:n.data.readBigUInt64LE(1)};
  if(n.data.length===10&&n.data[0]===12&&n.accounts.length===4){requireValue(n.accounts[1]===mint&&n.data[9]===decimals,'SETTLEMENT_TOKEN_MISMATCH');return {from:n.accounts[0],to:n.accounts[2],authority:n.accounts[3],amount:n.data.readBigUInt64LE(1)};}
  return null;
}
function tokenBalance(chain,which,account,terms) {
  const list=chain.tx.meta[which];requireValue(Array.isArray(list),'TOKEN_BALANCE_HISTORY_REQUIRED');
  const index=chain.keys.indexOf(account),items=list.filter(x=>x.accountIndex===index);
  if(!items.length&&which==='preTokenBalances'&&terms.createBaseAta&&chain.pre[index]===0n)return 0n;
  requireValue(items.length===1&&items[0].mint===terms.targetMint&&items[0].owner===terms.workerAddress&&items[0].programId===terms.tokenProgram&&
    items[0].uiTokenAmount?.decimals===terms.decimals&&/^(0|[1-9][0-9]*)$/.test(items[0].uiTokenAmount.amount),'TOKEN_BALANCE_HISTORY_REQUIRED');
  return BigInt(items[0].uiTokenAmount.amount);
}
function provePurchase(chain,t,principalLamports) {
const {keys,pre,post,nodes}=chain; let principal=0n,burned=0n;
    const pool=t.venue==='pool',buys=nodes.filter(n=>n.depth===1&&instructionIs(n,'buyV2',pool));
    requireValue(buys.length===1&&buys[0].committed,'BUY_EXECUTION_REQUIRED');const buy=buys[0],a=instructionAccounts(buy,'buyV2',pool);
    const ata=getAssociatedTokenAddressSync(new PublicKey(t.targetMint),new PublicKey(t.workerAddress),false,new PublicKey(t.tokenProgram)).toBase58();
    requireValue(a.baseMint===t.targetMint&&a.user===t.workerAddress&&a.baseTokenProgram===t.tokenProgram&&a.quoteMint===NATIVE_MINT.toBase58()&&a.quoteTokenProgram===TOKEN_PROGRAM_ID.toBase58()&&
      (pool?a.userBaseTokenAccount:a.associatedBaseUser)===ata&&buy.data.readBigUInt64LE(8).toString()===t.tokenUnits&&buy.data.readBigUInt64LE(16).toString()===t.maxQuoteLamports&&
      (pool?buy.data.length===24:buy.data.length===25&&buy.data[24]===0),'BUY_TERMS_MISMATCH');
    const burns=nodes.filter(n=>n.programId===t.tokenProgram&&n.data[0]===15);
    requireValue(burns.length===1&&burns[0].depth===1&&burns[0].committed&&burns[0].data.length===10&&burns[0].data[9]===t.decimals&&
      canonicalJson(burns[0].accounts)===canonicalJson([ata,t.targetMint,t.workerAddress])&&burns[0].data.readBigUInt64LE(1).toString()===t.tokenUnits&&Number(burns[0].path)>Number(buy.path),'BURN_EXECUTION_REQUIRED');
    burned=BigInt(t.tokenUnits);let bought=0n;
    for(const n of nodes.filter(n=>descendant(n,buy))){
      const base=n.accounts[0]===(pool?a.poolBaseTokenAccount:a.associatedBaseBondingCurve)?tokenTransfer(n,t.tokenProgram,t.targetMint,t.decimals):null;
      if(base){requireValue(base.from===(pool?a.poolBaseTokenAccount:a.associatedBaseBondingCurve)&&base.to===ata&&base.authority===(pool?a.pool:a.bondingCurve),'UNEXPECTED_BASE_TRANSFER');bought+=base.amount;}
      if(pool){
        const quote=n.accounts[0]===a.userQuoteTokenAccount?tokenTransfer(n,TOKEN_PROGRAM_ID.toBase58(),NATIVE_MINT.toBase58(),9):null;
        // For legacy SPL base, disambiguate transfers using their source ATA.
        if(quote&&quote.from===a.userQuoteTokenAccount){requireValue(quote.authority===t.workerAddress&&[a.poolQuoteTokenAccount,a.buybackFeeRecipient].includes(quote.to),'UNEXPECTED_QUOTE_TRANSFER');principal+=quote.amount;}
      }else if(n.committed&&n.programId===SystemProgram.programId.toBase58()&&n.accounts[0]===t.workerAddress){
        requireValue(n.data.length>=4,'UNEXPECTED_WORKER_DEBIT');
        if(n.data.readUInt32LE(0)===2&&n.data.length===12&&[a.bondingCurve,a.creatorVault,a.feeRecipient,a.buybackFeeRecipient].includes(n.accounts[1]))principal+=n.data.readBigUInt64LE(4);
        else requireValue(n.accounts[1]===a.userVolumeAccumulator,'UNEXPECTED_WORKER_DEBIT');
      }
    }
    requireValue(bought===burned&&burned>0n&&tokenBalance(chain,'preTokenBalances',ata,t)===tokenBalance(chain,'postTokenBalances',ata,t),'BOUGHT_BURNED_MISMATCH');
    if(pool){const q=keys.indexOf(a.userQuoteTokenAccount);requireValue(q>=0&&pre[q]===0n&&post[q]===0n,'WSOL_CLOSURE_REQUIRED');}
    requireValue(principal>0n&&principal<=BigInt(t.maxQuoteLamports)&&principal<=BigInt(principalLamports),'SETTLEMENT_PRINCIPAL_LIMIT');
return {principal,burned};
}
return {provePurchase};
}
