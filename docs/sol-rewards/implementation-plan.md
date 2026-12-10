# The Bull Pad — SOL rewards implementation plan

Status: P0/P1 and the P2/P3 service core are implemented. P4 now includes unsigned collection preparation, strict payout verification and durable external-history indexing; conservative same-transaction creator-sweep qualification and durable held-receipt reassessment are implemented, with finalized shared-worker cash verification and unsigned reservations now implemented; complete historical attribution and signed debit settlement remain open. The [service handoff](../../services/sol-rewards/README.md) and [P3 review](p3-implementation.md) distinguish implemented custody/recovery from remaining hosted and on-chain acceptance gates. Production deployment and financial activation remain disabled.

Updated: December 10, 2026 (America/Los_Angeles).

The [December 9 SDK/readiness review](sdk-readiness-review-2026-12-09.md) identified the next-work order. The [compatibility and reassessment follow-up](p4-reassessment-and-compatibility.md) implements the account-reader, diagnostic/versioning and held-receipt recovery fixes. It records package/documentation/runtime differences, a reproduced short-pool decoding failure, incomplete verification diagnostics, and the remaining P4–P7 gates. The review does not upgrade dependencies or enable execution.

## Decisions and scope

This plan supersedes the earlier BEAR-paired 80/20 proposal. It implements the user-confirmed SOL policy and the subsequent requirement for exceptional logging and exact `BULL` mint suffixes.

| Requirement | Decision |
| --- | --- |
| Pair | Every new supported launch is SOL-paired. Use the SDK's native-SOL representation and normalize the curve's default quote key to WSOL when deriving accounts. |
| Pump recipients | Exactly two: treasury 1,000 bps; dedicated worker 9,000 bps. |
| Treasury | `2VxQDDJc5TJr8axa3pnP1SzE6Mko3EcHUvLNrNhh7Nng` |
| Allocation of collected creator rewards | 10% treasury; 15% official-coin buy and burn; 74% originating-coin buy and burn; 1% operating reserve. |
| Official mint | Unset. The previous BEAR mint is explicitly not approved. Obtain the exact public mint before activation. |
| Worker | One recoverable managed signer initially; no private-key worker wallet per child coin. Its production public address is still required. |
| Mint suffix | Exact, case-sensitive `BULL`; generated mint keys are separate from the worker wallet. |
| Initial access | Authenticated administrators, enforced by the backend and by a wallet-bound launch intent. |
| Custody | Operated worker with audit evidence. Pump's recipient lock does not enforce downstream buy/burn spending. |
| Storage | Transactional money ledger and durable outbox; Base44 remains the app/authentication/reporting layer. |
| Activation | Disabled until policy, recipient custody, infrastructure and acceptance gates pass. |

Percentages divide creator-fee receipts, not token supply, trading volume, Pump protocol fees or LP fees. The 75% child service allocation consists of 74% purchases and 1% operations. The 15% and 74% are all-in swap-input budgets; network fees and account funding use operations. Pump's own `buybackFeeRecipient` is not the launchpad's official-token target.

Companion specifications:

- [Reward locking and authorization](reward-locking.md)
- [Logging, audit and recovery](logging-and-recovery.md)
- [BULL mint inventory and signing](vanity-mints.md)
- [Non-activatable policy example](policy.example.json)

## Current implementation status — December 10, 2026

P0 and the P1 foundation are committed. P2's atomic SOL creation/10–90 lock builder, backend/browser transaction review, pinned finalized state verifier, immutable launch approval/proof storage, and legacy-route retirement are implemented and tested locally. See [P2 implementation and evidence](p2-implementation.md).

P3 adds bounded BULL generation, authenticated encrypted envelopes, one-use reservations, restricted wallet-first mint signing, durable signed transactions, fenced submission/reconciliation and expanded audit events. [P3 implementation and path review](p3-implementation.md) records the tested boundaries and conservative one-message-per-mint recovery rule. The P3 record retains its 160-test evidence; the P4 record carries the current check results. Root typecheck has historical diagnostics that remain a release blocker.

P2/P3 release gates remain open: no deployed-program second-update rejection, real recipient payout, managed production custody, hosted gateway, real Phantom integration or production lock evidence is claimed. Launches remain paused. Worker and official public mint inputs are still unset. [P4 payout observation and history recovery](p4-implementation.md) are now implemented. [Conservative sweep funding certificates](p4-funding-controls.md) now produce a separate qualified ledger. All projections remain explicitly non-spendable while complete historical attribution, signed debit settlement and live acceptance remain open. P5 purchase/burn execution remains unimplemented.

The latest implementation passes 206 service tests, 65 historical claim/cycle tests and 7 treasury SDK tests, plus lint and frontend build. Reviewed account readers now handle supported shorter pools and current tax fields; startup verifies the SDK/IDL/lock manifest. Audit verification preserves schema v1 while schema v2 adds bounded causes. The new reassessment queue rechecks held receipts without resetting history, fences stale workers and preserves positive certificates. The [shared cash handoff](p4-shared-cash-reservations.md) adds migration 007, finalized wallet reconciliation, positive-certificate cash bindings, explicit seeds and unsigned principal/fee/rent reservations. Its budgets use only cash-bound cumulative entitlements, protecting rounding carry when receipts bind out of order. Complete historical provenance/deployment transitions, signed-attempt/debit settlement, signed collection and both purchase/burn paths remain next.

## Starting point and prior work

The branch `feat/sol-rewards-locking-observability` starts from current `main`, commit [`9862cb81a8f4e6de2d0596d76a66edee9005f51c`](https://github.com/doji0x/BEAR-Launchpad/commit/9862cb81a8f4e6de2d0596d76a66edee9005f51c), preserving The Bull Pad branding and latest app changes.

The previous [PR #17](https://github.com/doji0x/BEAR-Launchpad/pull/17) is closed without merging. Its head [`8a616543b7e234c260dd8e348717c5901f25f458`](https://github.com/doji0x/BEAR-Launchpad/commit/8a616543b7e234c260dd8e348717c5901f25f458) remains useful source material for atomic create/lock, SDK instruction validation, transaction-size handling, saved-message recovery, and production adapter tests. Port these deliberately; do not restore its BEAR-only quote or 100%-old-treasury policy.

The December 1 reports are the background evidence:

- `Burn_SOL_Fee_Plan_and_Worker_Architecture.pdf` — confirmed economic model and worker architecture.
- `BEAR_Launchpad_Research_and_Build_Plan.pdf` — historical source/test assessment; its pairing and allocation are superseded.

These reports are retained in the project conversation. All requirements needed to implement this branch are restated here, with public source references below.

Original main findings (P2 resolutions are recorded above):

| Area | Evidence and required change |
| --- | --- |
| `publicPumpLaunch` | Uses service-role records and supports fee configuration after launch; its source does not establish an admin check. Add backend authorization and atomic mandatory recipients. |
| `launchPumpCoin` | Has an admin check but also creates coins before a separate sharing action. Retire new-launch mutations or route them through the new mandatory policy. |
| `atomicV1PumpLaunch` / `atomicV1Rewards` | Admin-only server signing exists, but its instruction builder does not apply the new fee lock. Disable new creation for this release while preserving historical confirmation/recovery. |
| `publicAtomicV1Launch` | Already returns 410. Preserve retirement and test it. |
| `creatorClaimsCore.js` | Single historical mint/wallet; zero-vault early exit can miss unswept creator fees. Build a source-specific collector. |
| `rewardCycleCore.js` / `rewardCycleRunner.js` | Historical single-mint 80% logic and full-history reads. Preserve old records; add a distinct multi-coin engine. |
| SDK graph | Main's Pump manifest is 2.0.0; the closed feature used 4.0.0. Evaluate and pin documented Pump 4.1.0 / PumpSwap 2.1.0 with matching owned runtime imports and generated lockfile. |
| Authentication and deployment | Frontend guards do not replace backend controls. Verify deployed endpoint/runtime identity; a successful bundle is not a hosted integration test. |

## Delivery order and acceptance gates

| Milestone | Deliverable | Gate to proceed |
| --- | --- | --- |
| P0 — plan and contracts | This plan, reward-lock proof, logging requirements, BULL inventory lifecycle, fail-closed configuration. | Confirmed economics and suffix recorded; missing production inputs explicitly unset. |
| P1 — foundation and audit | SDK adapters; versioned policy validator; database migrations; append-only audit event/outbox contract; redaction; backend admin guard. | Runtime compatibility, auth denial tests, unique receipt constraints, audit crash tests and exact integer model pass. |
| P2 — mandatory launch lock | Port create + configure + final share update into one transaction; independent browser/server validation; finalized lock proof; retire bypass routes. | Second share update is rejected in a deployed-program test; both recipients receive exact verified shares; no unlocked launch path remains. |
| P3 — BULL mint supply | Isolated generator, encrypted inventory, atomic reservation, restricted mint signer, wallet-bound intent and exact-message recovery. | Case-sensitive suffix, no reuse, no secret leakage, reservation concurrency and Phantom partial-signature tests pass. |
| P4 — receipt ingestion and ledger | Pre/post-graduation collection, external distribution indexing, unique receipts, cumulative allocation and cash reservations. | Two source coins remain isolated under duplicate, concurrent, delayed and externally submitted payouts. |
| P5 — both purchase/burn paths | Curve/pool adapters, bounded all-in input, persisted signed attempts, actual acquired-token burn, failure recovery. | Buy-success/burn-failure never causes a replacement buy; wrong target/program and pending overspend are rejected. |
| P6 — operational scale | Durable queue, batch reads, reporting projections, alerts, signer limits, archive and restore, later official-purchase aggregation. | Load/crash/replay tests with hundreds of launches; measured queue delay/costs; no cardinality or concurrency failures. |
| P7 — controlled release | Capped canary, production lock/payout/burn evidence, review, staged enablement and runbooks. | Each release gate has recorded evidence; pause and recovery exercised; public displays match chain/accounting state. |

P1 includes logging before money moves. Public launch availability waits for the required BULL inventory; lack of inventory must not silently switch to random addresses. Work on schema, adapters and tests can proceed while the official mint and production worker address are pending.

## Ledger and arithmetic

Use integer atomic amounts throughout. JavaScript uses `BigInt` or validated decimal strings; SQL uses an exact integer/numeric representation that cannot overflow supported totals. Do not use floating point for lamports, token amounts or share calculations.

For a source mint, let `W` be cumulative qualified creator-fee SOL received by the worker. The same calculation is retained separately for observed payouts, but observed allocations are held information and never authorize spending. Qualified allocations also require the later cash-reservation and execution gates:

```text
official_entitlement = floor(W * 15 / 90)
child_entitlement    = floor(W * 74 / 90)
operations_credit   = floor(W *  1 / 90)
rounding_dust       = W - official_entitlement - child_entitlement - operations_credit
```

Credit only the increase in each cumulative entitlement. Keep the remaining 0–2 lamports unallocated until subsequent receipts resolve the fractions. Do not assign the residual to operations: that residual can decrease when another receipt arrives. Record Pump's actual treasury/worker transfers and any protocol rounding separately; `W / 0.9` is not chain evidence of a gross distribution.

Required records:

| Record | Essential invariant |
| --- | --- |
| `LaunchPolicy` | Unique cluster + mint; immutable policy version/hash, recipients, official target, token programs, activation slot, verified lock state. |
| `FeeReceipt` | Unique cluster + transaction signature + distribution invocation path + source mint + recipient. Authenticated program/source evidence and actual finalized transfers. |
| `LedgerEntry` | Append-only, exact amount, purpose, source receipt/cycle and reversible correction linkage. |
| `BudgetReservation` | Pending purchases and worst-case operating costs cannot be granted twice. Includes worker cash constraint and target ownership. |
| `Cycle` / `TransactionAttempt` | Distinguish source mint from target mint; one durable attempt identity and signed outbox per submission attempt. |
| `BurnReceipt` | Actual target mint, program, decimals, acquired and burned amounts, finalized signatures and originating allocations. |
| `ChainCursor` | Recoverable finalized history position with pagination, overlap and gap detection. |
| `AuditEvent` | Durable event written with each relevant state transition, not an optional log delivery. |

Database transactions must atomically insert a unique receipt, credit budgets, append the audit event and enqueue the next job. Reserve a purchase under coin/purpose and shared-worker locks. Release reservations only after authoritative finalization/expiry reconciliation. Lease expiration alone cannot release funds or permit a fresh transaction.

Per-purpose available budget is allocated minus finalized principal spend minus pending principal reservations. Operations funding and refundable rent are separate. Random deposits, operating top-ups, old wallet funds and rent refunds cannot create buyback entitlement.

## Collection and trading

Read both the curve and canonical pool when applicable. Newer Pump instructions can retain creator fees until swept. Include relevant sweeps before consolidation/distribution; use a same-transaction bundle where a trade between steps could refill the unswept bucket. A zero creator-vault balance must not bypass the sweep builder.

Ingest distributions performed by anyone. Validate the executing program and matching sharing config; do not trust unverified event-like log text or the worker's net wallet delta. Attribute gross reward credit separately from fees paid by the same transaction's payer. Reconcile intermediate sweeps and rent; never count accrual, sweep and distribution as three incomes.

Use the curve or verified canonical SOL pool according to current state. Pause during an unsupported migration interval; do not guess a replacement venue. Enforce exact-input caps including trading charges, minimum output, bounded price impact/priority fees and a fresh simulation. Deterministic simulation failure stops a new transaction; an unavailable simulation service yields a retryable preparation failure, not permission to spend.

After a purchase finalizes, verify its actual debit and token credit. Burn exactly the acquired tokens with the actual program/decimals. A failed burn resumes at burn. Preserve unrelated token balances. If source mint equals official target, keep the two funding purposes distinct and serialize the shared token inventory so the same tokens cannot satisfy two burns.

Later official-coin batches may combine source contributions, with deterministic attribution of actual spend, purchased tokens, burns and residual lamports. Initial proof uses separate small cycles. A blocked official leg cannot redirect its funds into the child leg or prevent unrelated, fully reconciled work indefinitely.

## Operations and deployment

- Use a dedicated durable worker and transactional store; do not create one independent Base44 scheduler per token. Reuse Base44 auth and expose safe read projections.
- Batch account reads and backfill events. Index active budgets/cursors instead of scanning all receipts each cycle. Start with a single signing coordinator; benchmark shared writable-account contention before bounded parallel submissions.
- The 1% operating allocation needs startup capital and a liquid floor. Estimate claim, both purchases, both burns, account deposits and failures before starting. A scheduler checks eligibility; it does not promise a transaction every interval.
- Set explicit per-coin/per-cycle/daily caps, price-impact and slippage limits, max priority fee, retry budget, minimum reward and operating floor. No unlimited defaults.
- Provision managed signing with recoverable custody and spend policy. Validate the exact public worker address before irrevocable recipient configuration. Never reuse an app user's Phantom key for unattended work.
- Migrations are additive and policy-versioned. Do not rename or relabel historical Burn receipts as this policy. Old launches need separate eligibility/migration review; an already locked wrong recipient cannot be fixed by editing a database row.
- Keep launch creation, reward collection, purchase, burn and global pause controls distinct. Pausing purchases still permits read-only reconciliation; burn recovery needs explicit policy and adequate operations funding.
- Verify RPC cluster/genesis, SDK/IDL versions, program IDs and deployed runtime. Readers must handle the transaction versions present in history, even when the app writes v0.
- Deploy frontend, handlers, retired routes, configuration and database migrations coherently. Do not let an older deployment bypass a new policy check. Signed launch intent includes the policy hash.
- Preserve existing main branding/auth updates. Run the relevant regression suites after porting, plus lint/build/typecheck. Diagnose the current typecheck baseline; do not silently waive it using earlier test counts.

## Missing inputs before activation

1. Exact official mint, its token program/decimals, burn support and supported liquidity route. No previous-mint fallback.
2. Dedicated worker public key and verified custody/recovery path. Treasury address ownership is also a pre-lock operational check.
3. Transactional database, worker hosting, archival RPC, log/export/archive destinations and service identities.
4. Measured operating seed/floor, transaction/volume caps and alert thresholds.
5. Successful protocol negative tests, hosted auth tests, crash/replay tests and capped end-to-end evidence.

These block activation, not the plan, local interfaces or offline development. Do not request private keys in chat.

## P1 implementation verification

The foundation implementation passed 31 dedicated tests, including actual PostgreSQL concurrency/rollback, 500 synthetic coins, lost connections and commit responses, audit integrity, bounded logging, and direct launch-handler authorization. Existing claim/cycle tests passed 65/65. Lint and the frontend build passed.

The untouched `8fb170c` baseline reproduces the 3 historical treasury transaction-size failures and the same 426 frontend typecheck diagnostics. These were the P1 baseline blockers. P2 fixes the treasury fixture’s missing static protocol fee accounts and records current results separately; the transaction limit is unchanged. See the [foundation handoff](../../services/sol-rewards/README.md) for commands, database role boundaries and remaining infrastructure/chain-verification work.

## P0 verification (historical)

On December 2, an isolated installation of the official Pump SDK 4.1.0 and PumpSwap SDK 2.1.0 successfully built and decoded unsigned `createV2`, `createFeeSharingConfig` and `updateFeeSharesV2` instructions. The decoded final shares were exactly treasury 1000 and a public-key test fixture 9000. The installed IDL included revoked-sharing-admin error 6009. Base58 decoding rejected `bull` and accepted `BULL`.

No RPC call, wallet signature, actual mint generation or on-chain revocation test was part of that probe. The fixture is not a selected production worker. These checks establish builder/encoding compatibility only; P2 retains the required deployed-program test and finalized per-mint proof.

The plan's JSON allocation totals, disabled activation, unset official/worker addresses, local Markdown links and whitespace were checked. Application tests are deferred until implementation changes; prior branch test results are not represented as passing this future engine.

## Primary references

- [Pump SDKs and current releases](https://github.com/pump-fun/pump-public-docs#sdks)
- [Creator fee sharing](https://github.com/pump-fun/pump-public-docs/blob/main/docs/instructions/CREATOR_FEE_SHARING.md)
- [Coin creation and SOL creator-fee behavior](https://github.com/pump-fun/pump-public-docs/blob/main/docs/instructions/COIN_CREATION.md)
- [Fee sweeps](https://github.com/pump-fun/pump-public-docs/blob/main/docs/instructions/SWEEP_FEES.md)
- [Curve V3 trades](https://github.com/pump-fun/pump-public-docs/blob/main/docs/instructions/TRADE_V3.md) and [PumpSwap V2 trades](https://github.com/pump-fun/pump-public-docs/blob/main/docs/instructions/PUMP_SWAP_TRADE_V2.md)
- [Solana confirmation and expiration](https://solana.com/developers/cookbook/transactions/confirmation), [BurnChecked](https://solana.com/developers/docs/tokens/basics/burn-tokens), [production signing](https://solana.com/developers/docs/core/transactions/signing-in-production)
- [Base44 entity uniqueness/concurrency](https://docs.base44.com/developers/backend/resources/entities/entity-schemas)
- [PostgreSQL locking](https://www.postgresql.org/docs/current/explicit-locking.html) and [constraints](https://www.postgresql.org/docs/current/ddl-constraints.html)

The initial documentation review was December 2, 2026; the [December 9 review](sdk-readiness-review-2026-12-09.md) adds current source/version comparisons and bounded read-only chain observations. Pin the approved SDK/IDL/runtime combination and revalidate chain behavior during implementation; documentation is not live transaction-execution evidence.
