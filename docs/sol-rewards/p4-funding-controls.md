# P4 conservative creator-fee qualification

December 8, 2026; recovery follow-up December 9. Follow-up to [payout verification and history recovery](p4-implementation.md), on the same branch and PR. No financial activation, deployment or chain transaction is included.

The payout verifier establishes actual money received. This increment adds a separate, conservative funding certificate for creator fees proven by authenticated sweeps in the **same isolated collection transaction**. It keeps older balances, donations, unexplained inputs and rent out of the qualified ledger. Cash reservations and purchase/burn execution remain unimplemented; all public projections still report `spendable: false`.

## Supported proof

`funding-proof.js` runs only after successful finalized transaction/signature, invocation trace, program-pin, source, lock and payout verification. It accepts one top-level payout with this exact SDK-derived order:

- Optional bounded compute-budget instructions, then a curve creator sweep and distribution; or
- Compute budget, curve creator sweep, canonical pool creator sweep, V2 native consolidation and distribution.

Every account and instruction in that sequence must match the pinned SDK. Additional instructions, wrappers, multiple payouts, non-native assets or unsupported shapes do not receive a certificate. Their valid payouts remain recorded and held.

Both sweep events must be authenticated direct Anchor CPI events of the correct program/instruction, with the exact mint/curve/pool/recipient and **creator bucket 1**. Protocol bucket 0 never qualifies. An absent empty-sweep event contributes zero proven fees. Failed, malformed or contradictory origin evidence cannot erase a valid payout; it produces an allowlisted hold reason.

The curve event identifies the protected `BondingCurve.creatorFee` amount moved to this mint's creator vault. The isolated sequence and explicit native-vault debit guard prevent an intervening System Program transfer, account funding, allocation or assignment before the verified distribution. The SDK separately tops up required rent from the payer; that top-up is not a creator-fee event and is not qualified.

For the pool, the event must also match the actual SPL Token transfer from the canonical pool quote account to its creator WSOL account. The verifier locates the actual native forward from the AMM creator-vault authority into the Pump creator vault. It then subtracts a conservative upper bound on unrelated money that could have funded that forward:

```text
unknown_pool_money = opening_authority_lamports
                   + opening_WSOL_account_lamports
                   + external_System_Program_funding_into_those_accounts

pool_fee_lower_bound = min(authenticated_pool_creator_sweep,
                           max(0, actual_native_forward - unknown_pool_money))
```

`WSOL` in the formula refers to the native wrapped-SOL token account; all amounts are integer lamports. Opening lamports include the entire account balance, **including rent**. Account creation/top-ups are not counted as fee income. Internal WSOL unwrapping is not counted a second time. RPC native balances that have already lost JavaScript integer precision are rejected for qualification, rather than guessed.

This bound intentionally withholds some legitimate fees when older balances or rent cannot yet be attributed. It can under-qualify; the remainder stays held in the ledger. It does not subtract these costs from a purchase budget or declare them operating income.

For a supported, consistent collection:

```text
known_creator_fees = curve_sweep_fees + pool_fee_lower_bound
qualified_worker  = min(actual_worker_transfer, floor(known_creator_fees * 9000 / 10000))
held_worker       = actual_worker_transfer - qualified_worker
```

Known fees must not exceed the distribution's reported total. The actual treasury/worker transfers remain the original payout evidence; the formulas are conservative attribution bounds, not invented transfer amounts or a reconstructed gross total from `worker / 0.9`.

## Separate qualified ledger

Migration `005_funding_qualification.sql` adds immutable funding assessments, positive certificates and qualified allocation entries. Apply it after 001–004, then apply `funding-grants.sql` to the existing receipt-indexer group. No production migration has run.

| Record | Invariant |
| --- | --- |
| Original payout and allocation | Preserved unchanged as observed amounts. These rows alone never authorize spending. |
| Funding assessment | Bound to the exact payout evidence hash, source, policy, signature and instruction path. Holds have bounded, diagnostic reason codes. |
| Positive certificate | At most one per receipt for this method, bounded by the actual worker receipt and linked to the exact assessment. Cannot be edited or silently replaced. |
| Qualified coin state | Cumulative qualified worker amount and separate 0–2 lamport rounding dust, isolated per source mint. |
| Qualified allocation entries | The existing cumulative 15/90, 74/90 and 1/90 calculation, applied only to qualified worker amounts. |
| Public funding view | Actual observed amount, qualified amount, held remainder, qualified purpose allocations and explicit non-spendable status. No private payloads or custody details. |

A held observation may later receive its first positive certificate if an archival replay supplies previously unavailable evidence. A previously issued positive certificate is immutable: contradictory replay stops instead of changing historical entitlement. Releasing further held funds requires a separately reviewed additional-proof/adjustment method that prevents overlapping fee claims; this method cannot arbitrarily increase an earlier certificate.

Payout proof, observed receipt/allocation, funding assessment/certificate, qualified allocation, audit, notification and cursor transition share the same database transaction. Failure at any funding table or audit boundary rolls everything back. Replay cannot issue the same certificate or allocation twice.

Example: the curve sweeps 10,000 creator-fee lamports, and the vault also contains 50,000 unclassified lamports. A verified 54,000-lamport worker payout can qualify **9,000**, allocating **1,500 official / 7,400 child / 100 operations**. The other **45,000** worker lamports remain held. The unchanged raw payout is not used as an enlarged purchase budget.

## Limits and next gates

- This is a conservative same-transaction certificate, not complete historic attribution. Older per-trade fee payments, earlier separate sweeps, standalone external distributions and unsupported consolidations remain held until full vault/WSOL history is reconciled. That needs additional canonical-vault history cursors; a sharing-config payout cursor alone does not see every earlier inflow.
- Some supported pool fees remain held because the bound deliberately subtracts all opening account lamports/rent. Additional qualification requires new independent evidence, not changing the original receipt or checking an admin box.
- [Durable held-receipt reassessment](p4-reassessment-and-compatibility.md) is now implemented with bounded backfill, fenced leases and first-certificate-only recovery. There is no public cursor-reset or manual qualify endpoint.
- Runtime metadata and deployment semantics remain trusted dependencies. These methods use SDK-encoded fixtures; no mainnet certificate or live deployed-program acceptance has been established.
- Qualification does not reserve shared-worker cash, prove current solvency or authorize a signature. Before execution, implement purpose limits, shared cash/operating reserves, fresh balance ceilings, durable reservations and unresolved-attempt accounting. Do not spend held funds to cover another mint's shortfall.
- The production worker address, official mint, managed custody and hosted gateway remain unset/unintegrated. Both purchase/burn paths, independent audit archives, monitoring and capped release evidence remain required.

Validation covers actual encoded sweep/payout events, curve and graduated pool paths, protocol-fee rejection, unknown opening funds, account-funding/rent exclusion, unsafe-number rejection, held-to-first-certificate recovery, immutable positive certificates, source isolation, replay and atomic rollback at every new funding table. The full local service run passed 152 tests; the final additional vault-outflow regression passed in the 11-test funding suite, and all 25 history/funding database tests passed after that guard. The service suite now contains 153 tests. Historical claim/cycle tests (65), treasury SDK tests (7), lint and the frontend build pass. Root typecheck retains 418 existing diagnostics versus 426 at the recorded baseline, with no new normalized diagnostic text. Current code-commit CI is recorded in PR #18.

Primary references: [Pump fee sweeps and bucket meanings](https://github.com/pump-fun/pump-public-docs/blob/main/docs/instructions/SWEEP_FEES.md), [creator-fee sharing and native consolidation](https://github.com/pump-fun/pump-public-docs/blob/main/docs/instructions/CREATOR_FEE_SHARING.md), [pinned Pump SDK 4.1.0](https://www.npmjs.com/package/@pump-fun/pump-sdk/v/4.1.0), and [Anchor CPI events](https://www.anchor-lang.com/docs/features/events).

Current validation and migration 006: [compatibility and reassessment handoff](p4-reassessment-and-compatibility.md), 173 service tests plus 72 historical regressions; the earlier counts above describe the original funding increment.
