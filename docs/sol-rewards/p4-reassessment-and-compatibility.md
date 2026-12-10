# P4 held-reward recovery and SDK compatibility

December 9, 2026. Implemented on `feat/sol-rewards-locking-observability`, following the [SDK/readiness review](sdk-readiness-review-2026-12-09.md). This increment fixes reviewed account decoding and audit compatibility and adds durable reassessment of held receipts. It submits no financial transactions and keeps all funding projections non-spendable.

Follow-up: the [December 10 shared cash implementation](p4-shared-cash-reservations.md) adds reward-to-cash verification and unsigned reservations. This document retains the December 9 validation record; signed debit settlement and complete historical attribution remain open.

The policy remains SOL-only, exactly 10% treasury / 90% worker recipients and gross allocations of 10% treasury, 15% official-token purchase/burn, 74% source-token purchase/burn and 1% operations. The official mint, production worker and operating limits remain unset. No previously rejected mint is substituted.

## Reviewed protocol readers

The runtime stays on Pump SDK 4.1.0 and PumpSwap 2.1.0. `services/sol-rewards/compatibility.json` pins the exact package versions, dependency lock hash, vendored IDL hashes, public documentation commit and reviewed account lengths. Startup verifies the installed versions/IDLs and lockfile. A dependency change needs a reviewed manifest update; this is not automatic acceptance of newer packages or program deployments.

`protocol-layouts.js` validates account owner, non-executable status, discriminator and an explicit list of known lengths before decoding. The lock verifier now uses the SDK's padded pool reader behind these checks, fixing the reproduced 261-byte pool failure. Arbitrarily truncated accounts and unknown extensions fail closed. A reviewed 300-byte pool requires its 13 reserved bytes to remain zero. A 211-byte pool lacks the creator identity required by our policy and still fails lock validation.

The reader also exposes current Global `minConfigurableCreatorFeeBps` / `block0TaxBps` and BondingCurve `createdAtSlot` / `taxExemptCreator`, which the pinned SDK omits. Historical prefixes default missing fields explicitly. Tests decode the previously recorded finalized 1104-byte Global account and verify its stored hash, minimum fee of 30 bps and creation-slot tax of 100 bps. This fixture is a dated public snapshot, not a hardcoded rate or fresh operational configuration. First-buy fee recipients continue to come from the finalized Global snapshot.

Per-launch program-data pins are still required. A changed deployment blocks verification. Full historical TradeEvent layout support, historical deployment transitions and live deployed-program acceptance remain open. The new readers do not claim to solve those gates.

## Durable reassessment

A zero-qualified receipt now queues a recheck in the same transaction as its payout, assessment, audit and indexer progress. Migration `006_funding_reassessment.sql` adds the work queue, immutable explicit requests, immutable attempt results and a narrow public status view. Earlier receipts can be discovered using bounded backfill without resetting any history cursor.

| Transition | Invariant |
| --- | --- |
| Enqueue | One job per receipt; indexer replay cannot reset a lease or reopen completed work. |
| Claim | PostgreSQL row lock / `SKIP LOCKED`, a new lease epoch and a durable audit event precede network reads. |
| Verify | Re-run the actual finalized payout and creator-sweep verifier. The original payout evidence hash and canonical evidence must match exactly. |
| Qualify | At most the first positive certificate; qualified allocations, attempt result, audit/outbox and completed state commit together. |
| Still held | Record the assessment and complete the recheck without crediting funds. Unsupported provenance remains held. |
| Retry | Only classified provider/unavailable-history errors retry automatically, with 30/60/120/240-second backoff and at most five claims. |
| Block | Changed deployment, changed lock, conflicting evidence, unsupported decoding, exhausted retries or unclassified verification failure require review. |
| Explicit request | A new UUID can reopen completed/blocked work after evidence repair. Replaying the UUID is idempotent; another receipt cannot reuse it. Active work cannot be stolen. |

Every commit checks the current lease epoch and expiry. A worker whose lease expires cannot commit its late network result after another worker takes over. A crash on the fifth claim blocks further automatic reads. A lost COMMIT response is resolved from durable state; the helper never blindly repeats a financial transition.

A preexisting positive certificate is acknowledged without replacement. Even a later replay with missing metadata cannot downgrade that certificate to a new held assessment. Positive certificates remain immutable; increasing a partially qualified receipt requires a different, independently reviewed additional-proof/adjustment method that prevents overlapping fee claims. This increment does not implement that method or complete historical vault attribution.

The queue is for read-only chain reassessment, not transaction submission. Its lease-expiry rules must not be reused to release money reserved by future signed purchase or collection attempts.

## Private integration and database roles

Apply migrations 001–006 in order, once each, under the migration owner. Provision `sol_rewards_funding_reviewer` as a separate NOLOGIN group and apply `reassessment-grants.sql` after the existing grants. The indexer can enqueue held work; the reviewer can qualify verified evidence and advance recovery jobs. The reviewer cannot write receipts, indexing cursors or launch proofs, or read custody inventory, wallet authorizations or saved signed transactions. Public readers cannot inspect private requests, attempts or RPC evidence.

The code expects an explicitly configured PostgreSQL pool and archival Solana connection. It does not load production credentials or start a scheduler automatically:

```js
import { createFundingReassessment } from './src/funding-reassessment.js';

const recovery = createFundingReassessment({ pool: reviewerPool, connection });
await recovery.backfill({ limit: 100 }); // repeat bounded batches during migration
await recovery.step();                 // one due receipt; returns idle if none
// After repairing the evidence for a held/blocked receipt:
await recovery.request({ receiptId, requestId: crypto.randomUUID() });
```

The request method is a private service boundary, not a public qualification endpoint. It accepts no amount, replacement proof, generic verifier or signing key. Connect it only through the future authenticated operator gateway. The public view always reports `spendable: false`.

Deploy migration/grants and the new worker package coherently: the new indexer needs the queue tables when recording held assessments. No production migration, role provisioning or service deployment was performed in this work.

## Audit continuity and diagnostics

`audit-v1.js` freezes the old event contract, service identity and severity rules. New writes use schema 2 and writer `sol-rewards/0.2.0`; verification dispatches by stored schema instead of rebuilding old records using today's writer version. Mixed v1/v2 chains and operational projections are tested. Unknown schemas, unreviewed writer identities, forged classifications and arbitrary extra fields are rejected. Future compatible writer releases must retain earlier reviewed identities; semantic schema changes need another frozen version.

`history.waiting` now records an allowlisted `verificationReason` and matching `retryClass`. For example, a program deployment change is distinguishable from missing archival history. Raw exception text, RPC URLs, tokens and SQL are never exported. Recovery adds typed queue/request/start/finish events linked to the source, policy, receipt and lease epoch. Existing public indexer status codes remain stable.

The durable journal and outbox are implemented; an external telemetry exporter, independently controlled immutable checkpoints, alert routing and restore drills remain required. A local hash chain alone does not prevent a database owner from rewriting history.

## Validation and remaining order

The final local run passed **173 service tests**, including real disposable PostgreSQL tests, plus **65 historical claim/cycle tests** and **7 treasury SDK tests**: **245 passing tests**. Lint and the frontend production build passed. Recovery cases include concurrent same-receipt workers, stale leases, five-attempt limits, explicit request replay/conflicts, backfill, secret-bearing RPC errors, changed deployment/payout evidence, atomic rollback, lost COMMIT responses, positive-certificate preservation and database-role boundaries. Existing tests cover 200 indexed source histories, 500-coin accounting and 500 mint reservations. These are synthetic chain fixtures and database capacity checks, not a production RPC throughput benchmark.

Root typecheck still reports 418 diagnostics versus 426 in the recorded base snapshot, with no newly normalized diagnostic text. Historical Atomic V1 CI references a deleted React page. Those broader release gates are not represented as passing.

Next work, in dependency order:

1. Complete canonical creator-vault / AMM authority / WSOL historical provenance, explicit event versions and deployment-transition evidence. Keep unsupported and partially certified balances held until independent non-overlapping evidence exists.
2. Implement shared-worker cash reconciliation and purpose/operations reservations, including rent, seed funding, unresolved attempts and finalized fee debits. Qualification alone cannot authorize spending.
3. Add restricted signed collection, then both purchase/burn state machines with actual token-lot accounting and burn-only recovery after a successful purchase.
4. Integrate managed custody, authenticated gateway, real Phantom review, export/alerts/restore, and capped deployed-program acceptance after the official mint, worker and limits are supplied.

References: [Pump creation-slot tax layout](https://github.com/pump-fun/pump-public-docs/blob/e244b35ba70864c029411e81ed1bbd4dee4d2926/docs/BLOCK0_TAX.md), [creator-fee sweeps](https://github.com/pump-fun/pump-public-docs/blob/e244b35ba70864c029411e81ed1bbd4dee4d2926/docs/instructions/SWEEP_FEES.md), [public IDL identities and snapshot evidence](sdk-review-2026-12-09.evidence.json), [funding proof and trust boundaries](p4-funding-controls.md).
