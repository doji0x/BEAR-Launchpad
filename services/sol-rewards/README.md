# SOL rewards foundation

P1 implementation, December 2, 2026. This package is a tested foundation, not an activated worker. It has no RPC collector, production receipt verifier, signer, broadcaster, purchase/burn executor, or public ingestion endpoint. No production database migration has been applied.

The approved release contract is [the implementation plan](../../docs/sol-rewards/implementation-plan.md). Launch transactions, on-chain revocation proof, BULL inventory and hosted deployment remain later gates. Existing admin launch builders still use their historical policy until P2 replaces/retire them.

## Implemented boundaries

| Component | Behavior |
| --- | --- |
| `base44/shared/solRewards/policy.js` | Fixed SOL pair, treasury and 10/90 recipients; 15/74/1 worker weights; exact BULL suffix; immutable canonical policy hash; explicit missing inputs. Any request to activate fails. |
| `base44/shared/solRewards/admin.js` | Authenticate with `auth.me()` and require an admin before body parsing, RPC, service-role entities or signing. The existing `publicPumpLaunch` handler uses this guard for every action. |
| `base44/shared/solRewards/audit.js` | Versioned, allowlisted fields; service/cluster, severity, outcome, correlation/optional trace IDs; exact amounts; no free-text error/context payload. |
| `src/ledger.js` | Immutable coin-policy binding; finalized verified worker credits; canonical receipt identity; per-coin row locking; cumulative integer allocation and dust. |
| `src/journal.js` | Receipt, allocations, sequenced hash-linked audit and notifications share one transaction; paged integrity verification. |
| `src/outbox.js` | Bounded notification batches, `SKIP LOCKED`, lease epochs and fenced acknowledgment. At-least-once delivery; consumers deduplicate by message ID. |
| `src/pump-adapter.js` | Pinned Pump 4.1.0 / PumpSwap 2.1.0 graph and offline final-share instruction builder. This helper alone is not a complete launch transaction. |

The app's historical SDK imports and root dependency lock remain unchanged. The dedicated package has its own exact versions and lockfile; P2 must pin the new hosted launch adapters coherently rather than silently mixing graphs.

## Accounting and trust boundaries

`draftPolicy()` intentionally leaves the official mint, worker and limits unset. `validatePolicy()` reports missing fields; `registerPendingCoin()` requires complete configuration and a valid BULL public mint. Registration fixes the policy hash and starts with an unverified reward lock. It cannot enroll a coin with incomplete targets and later silently change that coin's economics.

Receipt ingestion requires an injected trusted chain verifier and a previously verified lock. There is **no production verifier in P1**. Do not substitute the identity verifier used by the synthetic tests. P2 must record live lock proof; P4 must bind receipt evidence to actual Pump execution, the sharing configuration, source mint, recipient and finalized transfers. The normal writer database role cannot set `lock_verified`.

The receipt uniqueness key is `(cluster, signature, instruction_path, source_mint, recipient)`. Paths have canonical unsigned decimal indices. Conflicting amounts/evidence under an existing identity are rejected, not overwritten. Worker income is allocated cumulatively as `floor(W*15/90)`, `floor(W*74/90)` and `floor(W/90)`. Remaining 0–2 lamports stay unallocated. A later credit can consume earlier dust; no dust is relabeled as operating income.

The SQL domain rejects fractional/negative values without rounding them. Node uses decimal strings and BigInt. This foundation records credits only; spending reservations, network costs, corrections, token obligations and settlement arrive with the later executor. Arbitrary wallet deposits cannot enter through this internal receipt API without the trusted verifier accepting them.

Database transaction failure rolls back the entire transition. A lost COMMIT response must be retried under the same receipt identity. There is no generic automatic callback retry. Notification lease expiration does not release money or authorize signing.

## Audit and access

Financial events are durable and unsampled. An audit write failure prevents the credit and queued work from committing. Exporter delivery is separate: a failed exporter leaves its message pending, while the durable journal survives. Before activation, implement and monitor export backlog limits and independently controlled archival checkpoints; the outbox is not an operational log destination by itself.

The implemented event families are authorization/request failure, policy registration, accepted/duplicate receipts, and allocation credits. Later stages must extend the schema for signing, RPC reconciliation, purchases and burns as specified in [logging-and-recovery.md](../../docs/sol-rewards/logging-and-recovery.md). Signed transaction recovery bytes are not stored by this notification outbox.

`publicPumpLaunch` authorization failures and unexpected top-level errors emit only bounded operational records and return a correlation ID. They do not claim to be durable financial events. Raw exception text is omitted. The legacy handler's remaining validation/simulation responses are not a complete logging migration and remain part of P2's review.

Immutable tables reject UPDATE, DELETE and TRUNCATE. Worker grants omit history mutation and lock verification. Public readers receive only the finalized receipt/allocation projection. Database owners still control the database: a hash chain alone is not protection against an owner rewriting the entire history. Independent checkpoints, custodial signer boundaries and restore drills remain required.

## Local verification

Use Node 24 and a non-root account. From the repository root:

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm --prefix services/sol-rewards ci --ignore-scripts --no-audit --no-fund
npm --prefix services/sol-rewards test
npm run lint
npm run build
```

The test runner provisions a disposable PostgreSQL 19 cluster on loopback with an ephemeral password. It runs actual SQL, concurrent independent connections, role checks and failure injection, then removes the cluster. It needs no production URL, wallet key or RPC. Native test binaries are a development dependency; symlink restoration is explicitly enabled for installs that disable lifecycle scripts. The native server runs outside Node's test child process so its exit hook cannot race test-result reporting.

Tests cover 500 synthetic coins, duplicate and concurrent payouts, 10,000 one-lamport allocations, interrupted database connections, lost commit responses, failures at audit/ledger/outbox writes, stale lease acknowledgments, secret/log injection, and the actual launch handler's authorization boundary. Synthetic public mints/signatures are not deployed accounts. SDK tests build/decode unsigned instructions only; they do not prove live revocation.

The dedicated GitHub workflow runs the same foundation suite, lint and build. Local build success without hosted Base44 app settings does not establish hosted behavior.

## Before infrastructure deployment

1. Select the database/hosting and managed signer; provide the official public mint and worker public address, then validate the full policy. Never put private keys in configuration documents or chat.
2. Apply `migrations/001_foundation.sql` once, in a transaction, using a separate migration owner. It intentionally fails if the schema already exists; do not drop a populated schema to rerun it.
3. Have the infrastructure administrator provision `sol_rewards_writer` and `sol_rewards_reader` NOLOGIN group roles and separate login identities; apply `migrations/worker-grants.sql`. Never grant the migration-owner role to the worker. Review TLS, connection limits, backups and recovery before connecting a service.
4. Keep the service disabled. No production database connection is inferred from the environment. Callers must inject a correctly configured pool and chain verifier. P2/P4 must supply verified registration/ingestion adapters; P5 supplies signer/broadcaster enforcement.
5. Redeploy affected Base44 functions together when ready. This branch's source changes do not establish that the currently hosted endpoint has changed.

## Recorded check results and existing blockers

- Foundation: 31 tests passed, including the PostgreSQL suite.
- Existing claim/cycle suite: 65 passing.
- Lint and frontend build pass.
- Existing treasury suite: 4 passing, 3 failing because historical SOL/USDC/Token-2022 transactions exceed the V0 size limit (1286/1312/1311 bytes). The untouched baseline `8fb170c` reproduces these failures with the same installed root packages. Do not relax the size check; fix the new atomic composition in P2.
- Root typecheck: 426 diagnostics, byte-for-byte identical to the untouched `8fb170c` baseline. Root frontend files and dependencies are unchanged. Track this cleanup separately and resolve the relevant deployment blockers before release.

Sources: [Base44 backend/shared-code deployment](https://docs.base44.com/developers/backend/resources/backend-functions/overview), [node-postgres transactions](https://node-postgres.com/features/transactions), [PostgreSQL isolation](https://www.postgresql.org/docs/current/transaction-iso.html), and the Pump/Solana references in the release plan.
