# P4 reward-to-cash verification and shared worker reservations

Historical milestone record. The [P5 handoff](p5-implementation.md) supersedes the implementation gaps below and records completed historical attribution and signed execution.

December 10, 2026 (America/Los_Angeles). Implemented on `feat/sol-rewards-locking-observability`, following the [compatibility and reassessment work](p4-reassessment-and-compatibility.md). This increment adds a finalized native-SOL history ledger, reward-to-cash bindings and unsigned reservations. Every reservation reports `executable: false`. It does not submit transactions, migrate production infrastructure or enable the launchpad.

The agreed policy remains exactly 10% treasury / 90% worker. Qualified worker receipts are allocated cumulatively using 15/90 for official-token purchases, 74/90 for source-token purchases and 1/90 for operations. Both purchased tokens must eventually be burned. The official mint, production worker, custody and operating limits remain unset. Pump's locked recipients do not enforce downstream worker spending; the restricted executor and burn verification are still required.

## Implemented verification

| Boundary | Required evidence |
| --- | --- |
| Empty opening | A mainnet, on-curve worker with a finalized zero native balance, no signatures and either no account or an empty System-owned account. A previously used/funded worker requires a separate historical-bootstrap implementation. |
| Complete history window | Persist descending signature pages until the exact prior checkpoint is reached. Only the proved empty opening can end at an empty page. Apply the anchored window oldest first. |
| Cash transaction | Finalized transaction identity and real outer signatures; historical loaded addresses; exact safe-integer native pre/post balances; continuity with the preceding balance. |
| Ownership and debits | Reject worker signatures, worker outflows and non-transfer System instructions involving the worker, including zero-net and caught-CPI cases. Failed foreign transactions cannot credit the worker. |
| Reward binding | Re-run the actual pinned Pump payout and funding verifiers. Require the original payout hash/message/slot and positive funding certificate to match. Bind the receipt to the same indexed cash transaction. |
| Operating seed | Explicitly register a separately signed, isolated System transfer into the worker. Payouts, rent refunds and unknown deposits cannot automatically become seed funds. |
| Reservation | Under one database row lock for the worker, require complete history, a fresh finalized native balance, matching latest signature before/after the reads and a fresh source lock/program snapshot. |

The credit-only history reader deliberately stops at a worker-signed transaction, including a failed transaction that charges a fee or a net-zero transaction. Signed-attempt matching and finalized debit/fee/rent settlement are not implemented. A reservation does not promise that a later transaction can execute: the future executor must refresh its own evidence before signing.

RPC amounts outside JavaScript's safe integer range are rejected instead of rounded. RPC requests have a ten-second per-call deadline and bounded provider errors. Historical RPC metadata remains a trusted input; this is not an independent cryptographic proof of historical account balances or complete mainnet execution acceptance.

## Money rules and concurrency

Reservations derive purchase entitlements from the sum of **cash-bound positive certificates per source**, using the same integer allocation function as the accounting ledger. They do not sum historical per-receipt allocation deltas: verification can finish out of order, and a later delta may include rounding carry from an earlier, still-unbound receipt. A regression test binds the second of two nine-lamport receipts first and proves its official-token budget is one lamport, not two.

One worker row lock serializes binding, seed registration, cash advancement and reservation/state writes. Each coin retains its own official/source purchase budgets. Operating funds are pooled across the same worker, but all participating policies must agree on worker, official mint, treasury, seed, floor and wallet spending limits. Principal cannot pay transaction fees or rent. The caller supplies ceilings for those costs; enforcing a real transaction's exact fee/priority/rent bounds belongs to the future signing gate.

The reservation checks all of these constraints:

1. Source/purpose principal remains within its verified entitlement after outstanding reservations.
2. Fees, rent and the operating floor fit within explicitly verified seed funds plus the 1% operations allocation.
3. Principal plus fees and rent fit the per-cycle cap and shared wallet's unresolved daily exposure cap.
4. Cash covers all outstanding holds, the new hold and the floor, while preserving unexplained funds, held rewards and rounding dust.

All unresolved reservations count toward exposure, including those created before midnight. Nothing becomes available merely because a lease or day ends. A future settlement ledger must add realized daily spending before any completed reservation can be released. The current conservative cap is not a completed rolling expenditure implementation.

`reserve` uses an immutable UUID and exact request hash. Replaying an uncertain COMMIT returns the same reservation; reusing its UUID for different inputs fails. `cancelUnsigned` can cancel only `reserved` entries. `freeze` irreversibly changes a reservation to `frozen`; both application checks and a SQL trigger prevent thawing or cancellation. Frozen funds remain held across restarts. No signer consumes these reservations yet. Integrating a signer requires freezing before key access and implementing proof-based settlement; there is no administrative balance override or release-by-timeout API.

## Private integration

Apply migrations 001–007 in order, once each and transactionally under the migration owner. Provision `sol_rewards_cash_reconciler` and `sol_rewards_cash_reserver` as separate NOLOGIN groups and apply `cash-grants.sql` after the existing grants. These groups cannot read mint custody, wallet authorizations or saved launch transactions, or write original reward receipts. The public reservation view exposes source, purpose, target, ceilings, status and `executable: false`; private cash evidence and reservation snapshots remain restricted.

The service accepts explicit pools and an archival Solana connection. These are private methods for a future authenticated gateway, not public endpoints:

```js
import { createCashIndexer } from './src/cash-indexer.js';
import { createCashCredits } from './src/cash-rewards.js';
import { createCashReservations } from './src/cash-reservations.js';

const history = createCashIndexer({ pool: reconcilerPool, connection });
const credits = createCashCredits({ pool: reconcilerPool, connection });
const reservations = createCashReservations({ pool: reserverPool, connection });

// After verified source enrollment, before funding this new worker:
await history.open({ sourceMint });
// Repeated bounded calls: one signature page or transaction per call.
await history.step({ workerAddress, pageSize: 100 });
// After the relevant transactions have been indexed:
await credits.recordOperatingSeed({ workerAddress, signature: seedSignature, requestId: seedRequestId });
await credits.bindReward({ receiptId });
// Amounts come from operator-approved limits and the eventual reviewed builder.
await reservations.reserve({
  reservationId, sourceMint, purpose: 'child',
  principalLamports, feeCeilingLamports, rentCeilingLamports,
});
```

`purpose` is `official`, `child` or `collection`. Targets are derived from the approved policy/source, never supplied by the caller. Collection principal is zero; its fees and rent require operations funding. An unqualified receipt cannot be bound. After the existing reassessment service issues its first positive certificate, binding can be attempted again using independently reverified evidence.

## Durable logging and recovery

Migration 007 adds append-only openings, history pages, cash transactions, reward bindings, operating seeds and reservation evidence. SQL bounds all bindings/seeds against each transaction's actual credit and ties each reward binding to its original receipt, message, slot and funding certificate. Mutable cursors and reservation states are separate. Worker/signature and worker/reservation indexes support shared-wallet queries.

Successful state changes, audit events and outbox notifications commit together. Missing history, discontinuities and verification failures leave the cursor unchanged apart from a fenced diagnostic revision. A reservation business rejection rolls back its attempted hold, then records a bounded denial; storage failures propagate and never imply success. New schema-2 writes use `sol-rewards/0.3.0`; verification preserves v1 and reviewed `0.2.0` records. Raw provider errors, credentials, transaction bytes and arbitrary context are excluded from audit fields.

External log export, alerts, independently controlled audit checkpoints, restore drills and authenticated service hosting remain infrastructure work. Database owners and the configured verifier/RPC services remain trusted. Table permissions and hash chains do not remove those trust boundaries.

## Validation and next gates

The service suite exercises actual disposable PostgreSQL roles, concurrent sessions, failure injection and real signatures over synthetic SDK transactions. New cases cover 100 source coins sharing a worker, per-coin isolation, held/donated funds, explicit seeds, stale history/balances/locks, same-slot paging, restarts, lost COMMIT responses, failed/zero-net worker transactions, atomic audit/outbox failures, frozen holds and out-of-order rounding. These are controlled tests, not deployed-chain acceptance or production throughput measurements.

The final local run passed **206 service tests**, **65 historical claim/cycle tests** and **7 treasury SDK tests**: **278 passing tests**. Lint and the frontend production build passed. Root typecheck still reports 418 diagnostics versus 426 in the recorded base snapshot, with no newly normalized diagnostic text. The historical Atomic V1 React workflow still references a deleted page; these broader release checks are not represented as passing.

Remaining work, in dependency order:

1. Complete historical creator-vault / AMM authority / WSOL attribution, reviewed event versions and program-deployment transitions. Current positive certification still supports only the conservative same-transaction creator-sweep subset.
2. Add signed-attempt ownership, exact message/fee/rent verification and authoritative success/failure/expiry settlement to the shared cash ledger. Existing funded-wallet bootstrap needs its own proof path.
3. Implement restricted signed collection, then official/source purchase-and-burn executors with token-lot accounting and burn-only recovery after a successful purchase.
4. Supply the official mint and production worker/limits; integrate managed custody, authenticated gateway, Phantom acceptance, telemetry/restore and capped deployed-program tests. Keep financial activation disabled until those gates pass.

SDK versions remain Pump 4.1.0 and PumpSwap 2.1.0, with the existing compatibility manifest and package lock unchanged. References: [Pump creator sharing](https://github.com/pump-fun/pump-public-docs/blob/e244b35ba70864c029411e81ed1bbd4dee4d2926/docs/instructions/CREATOR_FEE_SHARING.md), [Pump fee sweeps](https://github.com/pump-fun/pump-public-docs/blob/e244b35ba70864c029411e81ed1bbd4dee4d2926/docs/instructions/SWEEP_FEES.md), [Solana signature history](https://solana.com/developers/docs/rpc/http/getsignaturesforaddress), [finalized transaction data](https://solana.com/developers/docs/rpc/http/gettransaction) and [transaction fees](https://solana.com/developers/docs/core/fees).
