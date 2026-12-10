# SDK and remaining-work review

Implementation follow-up: the [account-reader, audit and held-reward recovery changes](p4-reassessment-and-compatibility.md) now address the corresponding findings below. This review remains the dated evidence record; full historical provenance, deployment transitions, reservations and execution remain open.

December 9, 2026, America/Los_Angeles. Reviewed code: [`65cbcab7`](https://github.com/doji0x/BEAR-Launchpad/commit/65cbcab7d16f93b26c396ce737bd80b1f2075354), branch `feat/sol-rewards-locking-observability`, [PR #18](https://github.com/doji0x/BEAR-Launchpad/pull/18). This is a review and build-order update, not a dependency upgrade or financial activation.

The architecture still fits the confirmed policy: SOL pairs; exactly 10% treasury / 90% worker recipients; gross rewards allocated 10/15/74/1; both token purchases burned; exact BULL mint suffix. The next work should finish compatibility, fee attribution and shared cash reservations before adding spending. P1–P3 service components and part of P4 exist; the deployed product and end-to-end financial engine are not complete.

## Evidence and limitations

I inspected the service, SQL roles, audit contracts, launch/recovery paths, implementation records, installed SDK source and newer npm package source. The [machine-readable evidence](sdk-review-2026-12-09.evidence.json) records package integrity, official IDL blob identities, nine instruction comparisons, decoder probes and a public chain-account snapshot. No private keys, signed transaction payloads or credentials are included.

- The service suite passed again: **153 passed, 0 failed**. Prior code-commit CI also passed 65 historical claim/cycle tests, 7 treasury tests, lint and build; those checks were not rerun for this documentation-only review.
- Nine representative offline builders produced identical instruction bytes and account metadata between Pump 4.1.0 and 4.3.1: create, sharing initialization, final update, explicit-recipient first buy, both sweeps, AMM consolidation and both payout variants. This is encoding evidence, not proof of deployed-program behavior or complete dependency compatibility.
- Official docs/IDL snapshot: [`e244b35b`](https://github.com/pump-fun/pump-public-docs/tree/e244b35ba70864c029411e81ed1bbd4dee4d2926). All three IDL blob identities were checked against that commit.
- Two read-only finalized mainnet Global snapshots, slots **479573818** and **479574322**, had identical account data. The endpoint returned the expected mainnet genesis. Both raw-byte extraction and the current official IDL decoded `block0_tax_bps = 100`. These are point-in-time observations from one RPC provider, not independent-provider consensus or a transaction-execution proof.
- No live lock-revocation, reward-payout, funding-certificate or burn acceptance test was performed. Root typecheck and the inherited missing-page React fixture remain release blockers; the prior CI record is in PR #18.

## Findings to resolve before release

### R1 — Published SDKs, documentation and runtime state need a compatibility manifest

The service pins Pump **4.1.0** and PumpSwap **2.1.0**. npm's latest tags at review time were **4.3.1** and **2.2.0**. The documentation README still labels the older versions latest. Updating a version number alone will not establish compatibility.

The newer Pump package incorporates its AMM implementation instead of depending on the separate older PumpSwap package, adds quote-transfer-fee calculations and changes trade-event compatibility decoding. Its IDL still lacks the subsequently documented creation-slot tax fields. The current public PumpSwap IDL also lacks the `quote_transfer_fee` event tails present in the newer npm package. Keep these as explicit versioned schemas; do not combine whichever fields happen to appear in the newest file.

An offline probe encoded a 1104-byte Global and 206-byte BondingCurve using the current official IDL. Both Pump 4.1.0 and 4.3.1 decoded the earlier fields but omitted `block0TaxBps`, `minConfigurableCreatorFeeBps`, `createdAtSlot` and `taxExemptCreator`. Both accepted a current TradeEvent while omitting its `block0Fee`. Successful decoding alone therefore does not prove complete semantic coverage.

The [block-0 documentation](https://github.com/pump-fun/pump-public-docs/blob/e244b35ba70864c029411e81ed1bbd4dee4d2926/docs/BLOCK0_TAX.md) describes an extra protocol fee for a non-exempt trader in the creation slot, and says its rate is zero. The captured chain value was **100 bps (1%)**, not zero. It is part of protocol fees, not additional creator-reward income. Preserve the original launch wallet as `create_v2.creator`; after sharing changes `curve.creator`, the original wallet remains the documented tax-exempt creator. Ordinary worker buys after launch finalization occur later, but quoting/history code must still understand the fields and read live configuration.

The [November recipient rotation](https://github.com/pump-fun/pump-public-docs/blob/e244b35ba70864c029411e81ed1bbd4dee4d2926/docs/FEE_RECIPIENT_ROTATION.md) supplies a replacement protocol-recipient set. The captured Global contains that set; both inspected Pump packages still contain the old static default list. Our [`prepareAtomicLaunch`](../../services/sol-rewards/src/launch.js) already checks explicit first-buy recipients against Global, so this is not evidence that this guarded path accepts the stale list. Future trade adapters must preserve explicit, chain-validated recipients rather than use static defaults.

**Required:** record package integrity, dependency lock, selected IDL hashes, account/event layout versions and approved deployed-program hashes/slots together. Add versioned decoders and old/new layout fixtures, verify current-state readers, then decide whether to upgrade packages or add a narrowly scoped compatibility adapter. Retain existing instruction checks and negative tests. Preserve historical schemas for replay. SDK/IDL changes and deployed program changes require separate evidence; no automatic repinning.

### R2 — The lock reader rejects supported shorter pool accounts

[`lock-proof.js`](../../services/sol-rewards/src/lock-proof.js), line 37, uses the raw Anchor pool decoder. The installed PumpSwap SDK provides `PUMP_AMM_SDK.decodePool`, which handles earlier account layouts with missing trailing fields.

Reproduction: a correctly owned synthetic canonical pool with the expected mint, SOL quote and sharing-config creator, encoded in the documented 261-byte layout, is accepted by the SDK's padded decoder but raises `RangeError` through `readLockedAccounts`. The normal full 287-byte fixture passes. This is an availability/compatibility defect: the current path stops, rather than paying the wrong wallet. New-release coins may receive the full layout, but the shared reader must explicitly support or reject historical layouts before they enter any supported path.

**Required:** use the reviewed SDK's version-aware pool reader behind owner/discriminator/layout checks; preserve the same mint/quote/creator/mode checks. Add full-length, supported-short, truncated/unknown-layout and post-migration tests. Do not interpret arbitrary malformed data as a valid older account. This review records the defect; it does not change runtime code.

### R3 — Fee observation is not complete funding eligibility

[`funding-proof.js`](../../services/sol-rewards/src/funding-proof.js) qualifies only a conservative subset of creator fees in an isolated sweep/consolidation/distribution transaction. Unsupported transactions, separate earlier sweeps, old per-trade payments, unknown inputs and some pool rent remain held. [`reward-indexer.js`](../../services/sol-rewards/src/reward-indexer.js) scans the sharing config; that address is not a complete history of every upstream inflow. The positive certificate is intentionally immutable and cannot be silently increased.

**Required:** canonical creator-vault and AMM authority/WSOL history cursors, opening balances, account lifecycle/rent accounting, deployment-aware event decoding, unique provenance consumption and a durable reassessment queue. Trace each eligible fee through accrual, movement and distribution without crediting it repeatedly. Additional qualification must be a bounded new proof/adjustment, not an edit or operator checkbox. Preserve already supported proofs while adding historical coverage. Test donations, external collection, missing archives, multiple transactions in one slot, partial qualification and replay across program upgrades.

### R4 — Collection and spending lack a shared cash reservation boundary

[`fee-collection.js`](../../services/sol-rewards/src/fee-collection.js) only prepares an unsigned transaction. There is no collection signer/delivery service, shared-worker cash journal, worst-case operating reservation, purchase executor or burn-obligation executor in this package. Public projections correctly remain non-spendable.

**Required:** serialize reservations under the worker and relevant source/purpose locks; use only qualified entitlements, settled debits and pending reservations. Reconcile a fresh finalized cash snapshot at a consistent accounting cutoff. A wallet balance is a solvency ceiling, not a reward credit. Track native SOL, wrapped SOL and refundable rent without duplication. Reserve fees/account funding separately from the 15% and 74% swap budgets; account for fees on failed transactions. Unknown transaction outcomes retain reservations, even after a queue lease expires.

The 1% is a replenishment allocation, not a guarantee that every small coin can afford collection plus two purchases and two burns. Require operating seed/floor, minimum viable batches, bounded fees/retries and pause-on-shortfall. Do not fund shortfalls by silently reducing either buyback allocation or spending held deposits. The historical worker must remain separate from the new service's signer, balances and policy.

### R5 — Logs need actionable failure reasons and upgrade-safe verification

The durable journal, transactional outbox, redaction and hash links are implemented. However, `reward-indexer.js`, lines 139–140, reduces most domain verification failures to `VERIFICATION_FAILED`. Program drift, wrong recipients, migration gaps and incomplete invocation traces then lack a distinct persisted cause. The public API may remain broad while private audit evidence uses a bounded reason enum.

[`journal.js`](../../services/sol-rewards/src/journal.js), lines 32–35, revalidates saved events against today's event constructor and exact service-version string. Simply changing that string or an old event's severity rules would make valid older pages fail verification. Add historical schema validators before changing the envelope/version behavior.

**Required:** typed verification reasons, retry classification, code/SDK/IDL provenance, queue/cursor age, reserve shortfalls and outstanding-burn alerts. Implement the actual exporter, independent immutable checkpoints, backlog monitoring and restore verification. Mints/signatures belong in indexed audit records, not unbounded metric labels. Redaction must survive these diagnostic improvements.

## SDK guide for the next implementation

These are inspected API names, not a pre-approved transaction recipe. Pin the reviewed release and independently validate every built instruction before signing.

| Requirement | SDK/API guide | Application responsibility |
| --- | --- | --- |
| SOL mint and two-recipient lock | `createV2Instruction`, `createFeeSharingConfig`, `updateFeeSharesV2` | Atomic create/configure/final update; 1000/9000 shares; verify finalized active config and revoked admin. |
| Curve creator fees | `sweepCreatorFeeInstruction` | Resolve this mint's sharing-config creator vault; do not infer emptiness from vault balance alone. |
| Graduated fees | `sweepPoolCreatorFeeInstruction`, `transferCreatorFeesToPumpV2` | Keep residual curve sweep; verify canonical SOL pool and isolate WSOL/rent movements. |
| SOL payout | `distributeCreatorFees`; verifier also handles `distributeCreatorFeesV2` | Actual finalized recipient transfers and authenticated event scope; permissionless submissions must be indexed. |
| Curve purchase candidate | `OnlinePumpSdk.fetchBuyState`, `getBuyV3TokenAmountFromQuoteAmount`, `getBuyExactQuoteInV3InstructionRaw` | Exact all-in input and nonzero minimum output; current fee schedule, layout/tax compatibility, explicit buyback recipient, own price-impact check and simulation. |
| Canonical pool purchase candidate | `OnlinePumpAmmSdk.swapSolanaState`, `PUMP_AMM_SDK.buyExactQuoteInV2Instructions` | Owner/mint/program/vault checks; signed effective quote reserves; validate all wrapping/account-creation/closure instructions. |
| Actual token destruction | SPL `createBurnCheckedInstruction(account, mint, owner, amount, decimals, [], programId)` | Read mint owner/decimals; pass Token-2022 explicitly for new source coins; burn only the acquired obligation, then verify final execution. |
| Transaction recovery | Solana `getSignatureStatuses`, `getTransaction`, block height/blockhash APIs | Persist the complete signed message before sending; resend identical bytes; absence/timeout alone never authorizes another purchase. |

The [sweep reference](https://github.com/pump-fun/pump-public-docs/blob/e244b35ba70864c029411e81ed1bbd4dee4d2926/docs/instructions/SWEEP_FEES.md) distinguishes creator bucket 1 from protocol bucket 0 and describes fees retained until a sweep. Keep accrual, sweep and worker receipt as separate accounting stages. Pump's own protocol buyback is unrelated to our official-token purchase.

The [pool reserve reference](https://github.com/pump-fun/pump-public-docs/blob/e244b35ba70864c029411e81ed1bbd4dee4d2926/docs/VIRTUAL_QUOTE_RESERVES_FEE_ADJUSTMENT.md) requires pricing against the quote-vault token balance plus **signed** `virtualQuoteReserves`. Raw vault balance includes pending fees and is not interchangeable with liquidity.

The [v3 trade reference](https://github.com/pump-fun/pump-public-docs/blob/e244b35ba70864c029411e81ed1bbd4dee4d2926/docs/instructions/TRADE_V3.md) describes a buy crossing completion into the future pool's reserves. `partialFill: false` does not disable that crossing for ordinary coins. Initial execution should explicitly bound purchases below the reviewed crossing condition or validate and account for both legs. Do not assume a curve-to-pool transition is a trivial retry.

SDK slippage convenience parameters use **percent**, while our policy uses **basis points**. Some helpers also quantize the percentage. Prefer reviewed raw builders with integer `spendableQuoteIn` and minimum-output limits calculated directly from policy; a 100-bps limit is 1%, not a `100` SDK percent parameter. Minimum output is not a substitute for a price-impact check.

The [Solana burn reference](https://solana.com/developers/docs/tokens/basics/burn-tokens) defines `BurnChecked` as reducing both token balance and mint supply with a decimals check. A transfer to an inaccessible address is not that operation. Keep finalized acquired-token lots, reserved burns and unrelated token balances separate. All source coins purchasing the same official mint share inventory: serialize reservations so one lot cannot satisfy two obligations. A failed burn resumes at burn, without buying again.

## What “locked” will mean

Pump's documented final-share update revokes the sharing-config administrator. Our launch transaction builds that update atomically, and our proof requires the fixed recipients. The [fee-sharing contract](https://github.com/pump-fun/pump-public-docs/blob/e244b35ba70864c029411e81ed1bbd4dee4d2926/docs/instructions/CREATOR_FEE_SHARING.md) supports this approach. It does not establish that any hosted or historical launch already complies.

Two separate trust boundaries remain:

- The SDK's `adminCtoInstruction` documents a **protocol-authorized** route that can rewrite a fee-shared coin's configuration or terminate it for holder rewards. Program upgrades are another protocol authority boundary. App-admin revocation is not revocation of Pump's global authority.
- A normal worker wallet can sign transfers. The 15/74/1 spending policy is enforced by our service/custody, not by the recipient lock. An on-chain policy vault would require a different recipient design before launching, if that stronger guarantee becomes a requirement.

Require a deployed-program second-update rejection attributable to revoked authority, direct-claim/recipient-substitution negative tests, and real pre/post-migration payout evidence. Monitor config/creator/deployment drift before new work. Choose recoverable worker custody before the irreversible per-coin split: rotating key wrapping/access controls can preserve the address; changing the recipient address is not an ordinary app-admin recovery action after revocation.

## Remaining build order and acceptance

| Order | Work | Evidence required to finish |
| --- | --- | --- |
| 1 | R1/R2 compatibility manifest, account/event readers and specific verification logs | Current-state and historical layouts; dynamic recipients; nonzero tax fixtures; malformed data denied; preserved lock/payout encodings. |
| 2 | Complete P4 lineage and held-record reassessment | No double credit across trade/sweep/payout; proof-bound additions; external distributions and donations reconciled; archive gaps remain held. |
| 3 | P4 cash, operations and purpose reservations | Two concurrent coins cannot spend the same lamports; failed/unknown attempts retain exact costs/holds; cash shortfall blocks new signing. |
| 4 | Signed collection and P5 buy/burn state machines | Saved bytes before send; bounded quote/input; buy-success/burn-failure recovers at burn; same official-token account remains correctly attributed. |
| 5 | Production custody, gateway, UI and BULL inventory | Worker public key and official mint verified; managed custody/restore; real Phantom signatures; backend direct-call denial; no random-mint fallback. |
| 6 | P6 scheduling, exports, public accounting and alerts | Hundreds of active histories under provider limits; fair work selection, bounded concurrency, measured delay/cost, independently verified archive/restore and burn backlog alerts. |
| 7 | P7 release checks and staged acceptance | Resolve release-blocking CI issues; deployed lock/payout/burn evidence; pause/recovery drill; isolated historical-worker deployment; explicitly capped activation. |

Stages 1–4 can be developed with public fixtures while the official mint and production worker remain unset. The official mint still needs token-program/decimals/extension/burn and liquidity-route validation; do not assume an arbitrary mint has a compatible Pump SOL market. Keep a blocked official allocation reserved without redirecting it into the child allocation. Start with per-source purchases before aggregating the shared official leg.

One managed reward worker remains a viable initial design for hundreds of source coins with source-specific vaults, exact ledger identities and bounded signing. Do not generate a hot wallet per coin merely for attribution. BULL generation is a separate mint-key inventory problem; benchmark replenishment and reserve capacity before opening launches. Database isolation tests are not throughput or RPC-cost acceptance tests.

The next code increment should address the compatibility findings and logging reasons, then implement P4 reassessment and shared cash reservations. Purchases remain disabled until their prerequisites and execution acceptance are complete.

## Primary references

- Published packages: [Pump 4.1.0](https://www.npmjs.com/package/@pump-fun/pump-sdk/v/4.1.0), [Pump 4.3.1](https://www.npmjs.com/package/@pump-fun/pump-sdk/v/4.3.1), [PumpSwap 2.1.0](https://www.npmjs.com/package/@pump-fun/pump-swap-sdk/v/2.1.0), [PumpSwap 2.2.0](https://www.npmjs.com/package/@pump-fun/pump-swap-sdk/v/2.2.0). Source inspected from npm tarballs with integrity verified; exact identities are in the evidence file.
- [Official IDLs at the reviewed commit](https://github.com/pump-fun/pump-public-docs/tree/e244b35ba70864c029411e81ed1bbd4dee4d2926/idl), including the protocol CTO account/signature requirements. The newly listed Pump Fees `withdraw` uses a referral-vault PDA; its name alone is not evidence of a creator-sharing withdrawal bypass.
- [PumpSwap v2 instructions](https://github.com/pump-fun/pump-public-docs/blob/e244b35ba70864c029411e81ed1bbd4dee4d2926/docs/instructions/PUMP_SWAP_TRADE_V2.md).
- [Solana confirmation and expiration](https://solana.com/developers/cookbook/transactions/confirmation), [retry semantics](https://solana.com/developers/cookbook/transactions/retry), [transaction fees](https://solana.com/developers/docs/core/fees), and [transaction model](https://solana.com/developers/docs/core/transactions).

These notes preserve the reviewed evidence for future work. They are not a promise that a package version, cached document or RPC observation will remain current.
