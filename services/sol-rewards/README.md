# SOL rewards and atomic launch locking

P1–P6 private service core. This package includes locked SOL launch preparation, BULL inventory/custody interfaces, historical fee attribution, shared cash reservations, restricted signed collection, both atomic buy-and-burn executors and finalized settlement. The [P6 runtime handoff](../../docs/sol-rewards/p6-runtime.md) adds the private signer HTTP service, durable scheduler, operator endpoints and process configuration. Production signing/execution remain disabled. No production migration, hosting or financial transaction has been performed. See the [P5 execution and recovery handoff](../../docs/sol-rewards/p5-implementation.md) for the financial core.

The approved release contract is [the implementation plan](../../docs/sol-rewards/implementation-plan.md). The [P2 verification record](../../docs/sol-rewards/p2-implementation.md) documents behavior, database privileges and remaining activation gates. On this branch, legacy new-launch/reward-edit routes return 410 and the primary launch form is paused; saved status checks remain available. Deploy these changes coherently, never as a claim that live locks already exist.

The [P3 implementation and path review](../../docs/sol-rewards/p3-implementation.md) is the current custody/recovery handoff, including role provisioning, key-store boundaries, one-message-per-mint recovery and local capacity measurements.

The [P4 implementation and path review](../../docs/sol-rewards/p4-implementation.md) retains the earlier payout-proof/indexing record. Original observed payout proofs remain explicitly non-spendable; later independent certificates establish eligibility. The [funding-controls follow-up](../../docs/sol-rewards/p4-funding-controls.md) adds separate conservative creator-sweep certificates and a qualified ledger; older/unexplained amounts remain held.

The [worker environment-custody follow-up](../../docs/sol-rewards/worker-env-custody.md) implements the explicitly selected server-side `WORKER_WALLET` signer, public-address validation, a durable private signature journal and keyless recovery. It supersedes the requirement to select an external worker signing provider. The BULL mint inventory still needs its separate custody integration. No production key, database or broadcast was used.

## Implemented boundaries

| Component | Behavior |
| --- | --- |
| `base44/shared/solRewards/policy.js` | Fixed SOL pair, treasury and 10/90 recipients; 15/74/1 worker weights; exact BULL suffix; immutable canonical policy hash; explicit missing inputs. Any request to activate fails. |
| `base44/shared/solRewards/admin.js` | Authenticate with `auth.me()` and require an admin before body parsing, RPC, service-role entities or signing. The public, admin and atomic V1 historical handlers use this guard before every action. |
| `base44/shared/solRewards/audit.js`, `audit-v1.js` | Frozen v1 validation, schema 2 writes and bounded failure/retry diagnostics; allowlisted fields; service/cluster, severity, outcome, correlation/optional trace IDs; exact amounts; no free-text error/context payload. |
| `src/ledger.js` | Immutable coin-policy binding; finalized verified worker credits; canonical receipt identity; per-coin row locking; cumulative integer allocation and dust. |
| `src/journal.js` | Receipt, allocations, sequenced hash-linked audit and notifications share one transaction; paged integrity verification. |
| `src/outbox.js` | Bounded notification batches, `SKIP LOCKED`, lease epochs and fenced acknowledgment. At-least-once delivery; consumers deduplicate by message ID. |
| `src/pump-adapter.js`, `src/compatibility.js`, `src/protocol-layouts.js` | Pinned SDK/IDL/lock identities, reviewed account lengths, padded pool decoding, current tax fields and exact final-share instructions. |
| `src/launch.js` | Atomic SOL create/configure/lock, optional post-lock first buy, strict 1232-byte bound, verified frozen ALT reads, program pins and required simulation. |
| `src/lock-proof.js`, `src/program-pins.js` | Successful finalized transaction/signatures, exact message, historical loaded addresses and one finalized snapshot of token/curve/config/pool plus three pinned programs. |
| `src/launch-registry.js` | Single-use signed wallet intent; immutable exact-message approval before handoff; verified proof/readiness/audit/outbox commit together. |
| `src/mint-vault.js`, `src/mint-generator.js` | Bounded CSPRNG BULL search, AES-256-GCM envelopes, mandatory managed-key adapter, private durable reference file store and verified readback. No production key fallback. |
| `src/mint-inventory.js` | Atomic one-use reservations, actor quotas, policy/wallet binding, no mint recycling, explicit retirement only before signing intent. |
| `src/mint-signer.js` | Exact approved message, real wallet signature, refreshed vacancy/program/ALT/lifetime/simulation checks, durable authorization before key access, complete signed bytes before handoff. |
| `src/launch-delivery.js` | Broadcast disabled by default; saved bytes only, fenced leases, bounded retry, history reconciliation and proof-required finalization. |
| `src/fee-collection.js` | Unsigned curve/pool fee sweeps, consolidation and distribution; frozen ALT/size/simulation checks; no zero-vault shortcut. |
| `src/reward-proof.js` | Finalized transaction identity, current lock/pins, historical accounts, authenticated invocation/event scope and actual recipient transfers. |
| `src/funding-proof.js`, `src/funding-ledger.js` | Qualify a conservative subset of isolated same-transaction creator sweeps; separate qualified credits from observed payouts, deposits and rent. No cash reservation or spending. |
| `src/funding-reassessment.js` | Bounded backfill, durable held-receipt rechecks, fenced leases, exact original-proof identity, first-certificate-only recovery and immutable requests/results. |
| `src/reward-indexer.js` | Bounded persisted pagination, exact signature checkpoints, gap detection, source isolation, revision fencing and atomic proof/credit/audit commits. |
| `src/cash-indexer.js`, `src/cash-proof.js`, `src/cash-rewards.js` | Empty worker bootstrap, durable finalized cash history, exact positive-certificate bindings and explicit isolated seed transfers; all unassigned cash stays protected. |
| `src/cash-reservations.js`, `src/cash-rpc.js` | Shared wallet row locks, per-source cumulative budgets, operations/floor/fee/rent ceilings, bounded RPC, immutable snapshots, frozen holds and actual settled debits. Lease expiry never frees money. |
| `src/fee-history.js`, `src/fee-history-proof.js`, `src/historical-cash.js` | Finalized vault/WSOL replay, fixed scan cutoff, canonical block order, conservative historical certificates and non-overlapping cash bindings. |
| `src/worker-builder.js`, `src/worker-market.js`, `src/worker-signer.js` | Fixed SDK messages, bounded quotes/fees/rent, atomic exact-output buy/BurnChecked, fresh cash and program checks, durable restricted signing and custody-result recovery. |
| `src/worker-delivery.js`, `src/worker-executors.js` | Collection, official and source cycles; persisted bytes, fenced delivery and bounded retry; signing/broadcast disabled by default. |
| `src/worker-settlement.js`, `src/worker-expiry.js` | Exact finalized signed-attempt proof, actual fee/principal/rent/burn settlement, strict archive-based expiry and never-signed abandonment. |
| `src/private-http.js`, `src/worker-signer-http.js`, `src/runtime-config.js` | Authenticated attempt-only signing/recovery, worker scope, bounded requests, process key isolation, verified remote TLS and safe database-role checks. |
| `src/worker-runtime-store.js`, `src/worker-scheduler.js`, `src/worker-runtime.js` | Durable immutable cycle IDs, fenced wallet leases, fair persisted source/binding visits, history-before-spend and paused recovery through existing financial modules. |
| `src/collection-preview.js`, `src/worker-runtime-http.js`, `scripts/start-runtime.js` | Advisory SDK fee threshold, private status/wake/bootstrap/seed endpoints and explicit two-process hosting with execution disabled in examples. |
| `src/lib/solRewardsLaunchReview.js` (repository root) | Independent browser rebuild and RPC-loaded ALT validation. Inject the pinned SDK when integrating the future gateway; this reviewer does not sign or activate the retired UI. |

The app's historical SDK imports and root dependency lock remain unchanged. The dedicated package has its own exact versions and lockfile; the future hosted gateway must use the dedicated pinned graph. Browser review is a dependency-injected module tested with that graph; the retired UI does not import a new SDK or sign launches.

The [December 9 SDK/readiness review](../../docs/sol-rewards/sdk-readiness-review-2026-12-09.md) records the package/IDL/runtime differences. The [implemented compatibility, diagnostics and held-reward recovery](../../docs/sol-rewards/p4-reassessment-and-compatibility.md) addresses the reproduced short-pool failure and audit-version gap, adds current account fields and durable reassessment, and records 173 passing service tests. The [December 10 cash handoff](../../docs/sol-rewards/p4-shared-cash-reservations.md) adds verified cash and unsigned reservations, and records 206 passing service tests plus 72 historical regressions. The [P5 handoff](../../docs/sol-rewards/p5-implementation.md) adds supported historical provenance, signed collection, both purchase/burn paths and settlement. Program-upgrade transitions, arbitrary funded-wallet import and live acceptance remain separate gates.

## Accounting and trust boundaries

`draftPolicy()` intentionally leaves the official mint, worker and limits unset. `validatePolicy()` reports missing fields; `registerPendingCoin()` requires complete configuration and a valid BULL public mint. Registration fixes the policy hash and starts with an unverified reward lock. It cannot enroll a coin with incomplete targets and later silently change that coin's economics.

P4 uses `createRewardIndexer` with the real payout verifier; it accepts no caller-supplied payout amount or generic verifier callback. Do not substitute the identity verifier used by foundation tests. Migration 004 requires every new receipt to have a matching distribution proof at COMMIT. The normal writer and indexer roles cannot set `lock_verified`.

A valid payout does not establish the origin of every vault lamport. P4 records `fundingProvenance: "unverified"` and `spendable: false`; the ledger allocations are held observations, not authorization to purchase. A separate qualified ledger now uses conservative same-transaction creator-sweep certificates. Historical replay now provides additional certificates for supported histories. Reservations require exact cash bindings and complete worker history; the signed executor settles actual movement before releasing holds. Unknown history stays held. See the P5 record for supported layouts, archive trust and live acceptance gates.

The receipt uniqueness key is `(cluster, signature, instruction_path, source_mint, recipient)`. Paths have canonical unsigned decimal indices. Conflicting amounts/evidence under an existing identity are rejected, not overwritten. Worker income is allocated cumulatively as `floor(W*15/90)`, `floor(W*74/90)` and `floor(W/90)`. Remaining 0–2 lamports stay unallocated. A later credit can consume earlier dust; no dust is relabeled as operating income.

The SQL domain rejects fractional/negative values without rounding them. Node uses decimal strings and BigInt. The cash extension separates principal/fee/rent reservations and explicit operating seeds. Migration 009 adds actual signed debits and atomic burn settlement; source budgets subtract actual spend plus unresolved holds, while the wallet cap also includes spending settled within the preceding 24 hours. Arbitrary wallet deposits cannot enter through this internal receipt API without the trusted verifier accepting them.

Database transaction failure rolls back the entire transition. A lost COMMIT response must be retried under the same receipt identity. There is no generic automatic callback retry. Notification lease expiration does not release money or authorize signing.

## Audit and access

Financial events are durable and unsampled. An audit write failure prevents the credit and queued work from committing. Exporter delivery is separate: a failed exporter leaves its message pending, while the durable journal survives. Before activation, implement and monitor export backlog limits and independently controlled archival checkpoints; the outbox is not an operational log destination by itself.

The implemented event families include authorization/request failure, policy registration, launch approval, verified/rejected reward locks, inventory/reservations, custody authorization/replay/failure, signed transaction identity, RPC submission/reconciliation, accepted/duplicate receipts and allocation credits. P4 adds distribution, page, transaction-verification, checkpoint, bounded history-wait, cash-binding, seed, reservation, freeze, cancellation and bounded reservation-denial events. P5 adds historical certification, approved worker messages, signing, delivery, bounded execution failures and settlement outcomes/amounts/burned units under writer 0.4.0. Complete and wallet-partial transaction bytes live only in separate restricted recovery tables, never the notification outbox or audit exports.

Writer 0.5.0 adds `worker.custody_saved` with the attempt/message identity and evidence hash, committed with the private signature and outbox. All earlier reviewed writer identities remain valid. Custody results are separate from public transaction status and cannot be read by delivery, builder, cash reconciler or public reader roles.

`publicPumpLaunch` authorization failures and unexpected top-level errors emit only bounded operational records and return a correlation ID. They do not claim to be durable financial events. Raw exception text is omitted. Legacy creation/simulation/signing actions have been retired. Historical status updates do not enroll coins in the SOL rewards registry.

Immutable tables reject UPDATE, DELETE and TRUNCATE. Worker grants omit history mutation and lock verification. Public readers receive only finalized receipt/allocation and lock projections; they cannot read signed wallet authorizations or approval messages. Database owners still control the database: a hash chain alone is not protection against an owner rewriting the entire history. Independent checkpoints, custodial signer boundaries and restore drills remain required.

## Local verification

Use Node 24 and a non-root account. From the repository root:

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm --prefix services/sol-rewards ci --ignore-scripts --no-audit --no-fund
npm --prefix services/sol-rewards test
npm run lint
npm run typecheck
npm run test:frontend
npm run build
```

The test runner provisions a disposable PostgreSQL 19 cluster on loopback with an ephemeral password. It runs actual SQL, concurrent independent connections, role checks and failure injection, then removes the cluster. It needs no production URL, wallet key or RPC. Native test binaries are a development dependency; symlink restoration is explicitly enabled for installs that disable lifecycle scripts. The native server runs outside Node's test child process so its exit hook cannot race test-result reporting.

Tests cover 500 synthetic coins, 500 concurrent inventory reservations, duplicate/concurrent payouts, 10,000 one-lamport allocations, interrupted database connections, lost commit responses, failures at audit/ledger/outbox writes, stale lease acknowledgments, secret/log injection and handler authorization. P3 uses a deliberately public deterministic BULL test vector to test real signatures over the full SDK launch message, including the default lock verifier against simulated finalized history. Some P2 persistence tests separately inject labeled synthetic proofs. No fixture is a deployed account; none proves live program revocation, actual Phantom behavior or a real launch.

The dedicated GitHub workflow runs the same service suite, historical claim/treasury regression tests, lint and build. Local build success without hosted Base44 app settings does not establish hosted behavior.

## Before infrastructure deployment

1. Select database/hosting and separate mint-inventory custody. Configure `WORKER_WALLET` only in the private worker signer process; use the documented preflight to verify its public address. Provide the official mint and validate the full policy. Never put private keys in configuration documents or chat.
2. Apply `migrations/001_foundation.sql`, `002_launch_evidence.sql`, then `003_mint_custody.sql`, `004_reward_history.sql`, `005_funding_qualification.sql`, `006_funding_reassessment.sql` `007_shared_cash.sql`, `008_fee_attribution.sql` and `009_worker_execution.sql`, each once in a transaction with a migration owner. Do not rerun 001 or drop populated schemas. Migration 002 rejects preexisting verified flags without proof. Existing P2 approvals remain verifiable after 003 but cannot use custody without an inventory reservation. No migration has run in production.
3. Provision `sol_rewards_writer`, `sol_rewards_reader`, `sol_rewards_launch_verifier`, `sol_rewards_inventory`, `sol_rewards_reserver`, `sol_rewards_mint_signer`, `sol_rewards_launch_sender`, `sol_rewards_receipt_indexer`, `sol_rewards_funding_reviewer`, `sol_rewards_cash_reconciler` `sol_rewards_cash_reserver`, `sol_rewards_fee_historian`, `sol_rewards_worker_builder`, `sol_rewards_worker_signer` and `sol_rewards_worker_delivery` as NOLOGIN groups with separate service identities. Apply `worker-grants.sql`, `launch-grants.sql`, `custody-grants.sql`, `receipt-grants.sql`, `funding-grants.sql`, `reassessment-grants.sql` `cash-grants.sql`, `history-grants.sql` and `execution-grants.sql`. Never grant migration-owner/verifier/custody access to the receipt worker or public reader. Review TLS, connection limits, database/backup encryption and recovery before connecting services.
4. Apply `010_worker_env_custody.sql` once in a migration-owner transaction, then `env-custody-grants.sql`, before using environment custody. The P6 runtime additionally requires `011_worker_runtime.sql`, the `sol_rewards_scheduler` NOLOGIN group with a separate login, and `runtime-grants.sql`. Keep signing and broadcasting disabled. The [runtime instructions](../../docs/sol-rewards/p6-runtime.md) describe two isolated process environments and startup checks. Complete the authenticated launch gateway, mint custody, archive qualification, external audit export/reporting/alerts, restore drills, deployment load test and real Phantom/deployed-program acceptance before enabling execution.
5. Redeploy affected Base44 functions together when ready. This branch's source changes do not establish that the currently hosted endpoint has changed.

## Recorded check results and remaining blockers

See [P5 execution evidence](../../docs/sol-rewards/p5-implementation.md) for current counts; P2's record retains its earlier CI evidence. The historical treasury fixture still includes the required protocol fee recipients/quote ATAs, and the 1232-byte assertion remains strict.

The [frontend check repair](../../docs/sol-rewards/frontend-checks.md) resolves the historical typing and obsolete React-test failures. Local passes do not establish hosted Base44 behavior, deployed-program revocation, real recipient payouts, or custody safety. These remain explicit release gates.

Sources: [Base44 backend/shared-code deployment](https://docs.base44.com/developers/backend/resources/backend-functions/overview), [node-postgres transactions](https://node-postgres.com/features/transactions), [PostgreSQL isolation](https://www.postgresql.org/docs/current/transaction-iso.html), and the Pump/Solana references in the release plan.


## Official-first launch and hosting

The [P7 implementation](../../docs/sol-rewards/p7-live-launch.md) and [hosting guide](../../docs/sol-rewards/hosting.md) describe the new gateway, Base44 bridge, browser SDK review and private mint signer. `scripts/prepare-host.js` prepares new private configuration and credentials; `scripts/migrate-host.js` applies checksummed migrations; `scripts/start-launch.js` runs gateway, mint signer or inventory modes. They do not create infrastructure or enable production by themselves.

The first official mint targets itself for both burn allocations. A deployment can have only one active official binding. Unsigned retired attempts retain their history and cannot be recycled; any signed attempt requires reconciliation. Child reservations require the official launch's finalized SDK lock proof. The initial purchase is refused if it cannot fit atomically or if a newer block-zero tax cannot be quoted by the pinned SDK. Creation with zero initial buy remains a separate supported path.
