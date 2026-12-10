# Historical fee attribution and signed buy-and-burn execution

December 10, 2026 (America/Los_Angeles). Same branch: `feat/sol-rewards-locking-observability`. This record supersedes the implementation gaps in the earlier [shared cash handoff](p4-shared-cash-reservations.md). The [execution plan](p5-execution-plan.md) records the order and atomic-burn decision.

The private service core now covers historical attribution, signed collection, both purchase/burn purposes and finalized cash settlement. Production activation remains false. No production database was migrated, no custody provider was configured, and no financial transaction was broadcast. Offline fixtures exercise real SDK instructions, signatures and PostgreSQL, but are not live program acceptance evidence.

## Economics and supported routes

The locked recipients remain treasury `2VxQDDJc5TJr8axa3pnP1SzE6Mko3EcHUvLNrNhh7Nng` at 1,000 bps and the worker at 9,000 bps. Verified worker receipts allocate cumulatively at 15/90 official purchases, 74/90 source purchases and 1/90 operations. Both purchase purposes burn. Trading charges are inside each principal ceiling; network fees and account funding use operations. Unused principal stays with its original source/purpose.

Supported purchases use the pinned Pump 4.1.0 curve `getBuyV2InstructionRaw`, or PumpSwap 2.1.0 canonical SOL pool `buyV2Instructions`, followed by SPL `BurnChecked`. The buy requests a fixed output and bounded total quote input; curve partial fill is false. These instructions share one transaction. A burn failure rolls back the purchase; a finalized failed transaction still charges its actual transaction fee. There is no separate successful-buy/pending-burn state for these routes, and no legacy token-lot import.

This deliberately revises the earlier separate-buy/separate-burn plan. Existing official-token holdings are preserved: actual bought units must equal the burn, and the target ATA's pre/post units must match. Different source coins still retain separate principal accounting even when they share the official-token ATA. The engine never uses the old BEAR mint as a fallback.

Both targets require a supported Pump curve or canonical SOL pool, revoked mint/freeze authority, initialized token accounts, supported token programs/extensions and valid reserves. Mint metadata extensions are allowed; transfer-fee, transfer-hook and other unreviewed economic extensions are rejected. Pool quotes subtract retained protocol/creator fees and incorporate the SDK's signed virtual quote reserve. The price-impact guard conservatively includes trading fees. Non-SOL pools, unsupported modes, migration gaps, unavailable protocol fee ATAs and unknown account layouts stop preparation. An existing worker WSOL ATA blocks pool purchases: the executor creates its temporary WSOL ATA non-idempotently and closes it in the same transaction, preventing use of unrelated WSOL.

## Historical attribution

`fee-history.js` persists three signature streams: the source sharing-config creator vault, its AMM creator authority, and that authority's canonical WSOL ATA. Each scan fixes one finalized upper slot before pagination. Newer signatures wait for the next scan; one stream cannot advance past funds not yet seen by another. Same-slot transactions are ordered using the finalized block's signature list. Missing pages, block order, RPC bodies, runtime frames or balance continuity stop progress.

`fee-history-proof.js` replays exact native movements with separate balances for known creator fees and unclassified money. It authenticates pinned SDK event-CPI layouts and actual associated transfers. It handles prior curve/pool sweeps, WSOL transfers and closure, consolidation, supported direct creator payments, legacy curve sell credits and later externally submitted distributions. V2/V3 retained fee counters are qualified only on withdrawal, avoiding accrual/sweep double credit. Empty distributions do not require nonexistent worker receipts.

Initial funds are unclassified. Donations and refunded rent never create principal entitlement. Reviewed native/token rent floors protect the rent portion; these floors are read and persisted at opening, not independently reconstructed historical rent-sysvar proofs. Historical certificates are conservative lower bounds: an ambiguous partial outflow can permanently reduce attributable money rather than guess its origin. Unknown movements/layouts or changed deployments require evidence review, not an administrative balance override.

Migration 008 stores immutable openings, pages, hash-linked replay steps and receipt certificates; mutable cursors are separate. A historical certificate is tied to the original payout hash, instruction path and verified replay step. Cash binding re-verifies the original finalized payout and actual wallet transaction. For a receipt with both atomic-sweep and historical certificates, the budget uses their **maximum**, never their sum. The same receipt consumes cash credit once.

This is historical attribution from a verified launch under reviewed program pins. It does not import arbitrary old/funded worker wallets, decode every prior Pump event era, or automatically bridge program upgrades. Unsupported history remains held. Archived RPC completeness and execution metadata are trusted inputs, not independent cryptographic proofs of balances.

## Reservation, signing and delivery

| Boundary | Enforced behavior |
| --- | --- |
| Prepare | Derive the target from immutable source policy; refresh lock, programs and market; bound priority/transaction fees and peak account funding; use frozen active ALTs; enforce 1,232 bytes and successful simulation. |
| Approve | Freeze the reservation and commit the exact message, terms, lookup snapshots, expiry, simulation hash and audit/outbox together. One attempt per reservation. |
| Sign | Reconstruct the SDK message from fresh state and fixed saved terms; check the current cash checkpoint/balance; commit signing intent before custody; verify the returned Ed25519 signature; commit complete signed bytes before delivery. |
| Recover custody | `recoverSigned` retrieves an already-issued signature for the persisted intent. It does not generate a signature. This remains available with signing paused or after expiry. |
| Deliver | Acquire a fenced lease; commit the bounded attempt/audit before sending; send only persisted bytes. Timeout or lost response keeps the same signature and reservation. |
| Reconcile | Finalized status alone is insufficient. Cash indexing verifies the complete finalized transaction in wallet-history order, then settles atomically. Unknown worker signatures stop history. |
| Expire | Default disabled. Require independently validated archive configuration, an exact finalized block whose height exceeds expiry, an invalid old blockhash, repeated absent signature/body checks, complete cash history and an unchanged finalized balance/cursor at that cutoff. Missing RPC data alone cannot release funds. |
| Abandon unsigned | Only a prepared attempt with no durable signing intent can be abandoned, under the same wallet/state locks. After the first intent, this path is closed permanently. |

The managed custody adapter must enforce worker identity and idempotence by `(attemptId, messageHash)`. `signMessage` accepts the approved message bytes, never an HTTP-supplied transaction. `recoverSignature` must be a read-only retrieval of the same custody result. No environment private-key fallback is supplied. New signing and broadcasting default to disabled independently.

If preparation expires before signing intent, abandon it explicitly and use a new cycle ID. If custody may have signed, recover its exact signature; do not discard the reservation or replace the blockhash. If a finalized body is unavailable, keep the hold and repair the archive. If a retry limit is exhausted, reconciliation remains available. Production custody must preserve signed results durably; a permanently lost result with uncertain signing remains held.

## Settlement and shared cash

`worker-settlement.js` matches the persisted signed transaction byte for byte, verifies all signatures and historical loaded addresses, and rechecks source program/lock identities. Success requires complete authenticated invocation frames. Purchase settlement proves the buy's exact terms, actual base-token transfer, native/WSOL principal movement, matching `BurnChecked`, correct mint/program/decimals, unchanged preexisting target holdings and closure of temporary WSOL. Failure requires only the fee to have changed balances; no purchase/burn credit is reported.

Collection settlement reuses the actual payout verifier and separates **gross worker reward credit** from fee/rent paid by the worker. A 9,000-lamport payout with a 5,000-lamport transaction fee is a 9,000 credit and a 5,000 operations debit, rather than a 4,000 reward. Provenance certificates still determine how much of that payout is eligible.

Migration 009 stores immutable approvals, intents, signed transactions and settlements. A cash transaction satisfies `post - pre = credit - debit`. Settlement, cash evidence, reservation transition, attempt outcome, history cursor, audit and outbox commit together. SQL ties settlement identity/amounts to the reservation and signed cash proof; history cannot be edited. Never release a hold by deleting a row or changing a lease.

Available principal subtracts actual settled principal and unresolved reservations from each source/purpose entitlement. Operations subtract actual fees/rent and unresolved operations ceilings from verified seeds plus the 1% allocation, preserving the liquid floor. The wallet cap includes every unresolved hold plus spending settled in the previous 24 hours. Late finalization is counted at settlement time conservatively. Actual retained rent is an operations cost; unused temporary rent is released without being counted as income. Unrelated deposits and unqualified rewards stay protected.

## Integration and logging

Apply migrations 001–009 in order, once each in a transaction under the migration owner. After existing grants, apply `history-grants.sql` and `execution-grants.sql`. Provision these additional NOLOGIN groups with separate service identities: `sol_rewards_fee_historian`, `sol_rewards_worker_builder`, `sol_rewards_worker_signer`, `sol_rewards_worker_delivery`. The historian cannot mutate cash; the builder cannot read signed transactions; delivery cannot sign; the reconciler cannot access mint custody. Public views omit raw messages, signed bytes and private evidence.

Use private service composition, not direct public endpoints:

```js
const executors = createWorkerExecutors({ reservations, builder, signer, delivery });
await executors.collect({ cycleId, sourceMint, feeCeilingLamports, rentCeilingLamports });
await executors.buyAndBurnOfficial({ cycleId, sourceMint, principalLamports, feeCeilingLamports, rentCeilingLamports });
await executors.buyAndBurnSource({ cycleId, sourceMint, principalLamports, feeCeilingLamports, rentCeilingLamports });
```

Each distinct cycle/purpose uses its own UUID. Replays retain that UUID and exact economics. The calls above are a method inventory, not three calls to run with one UUID. Targets are never caller inputs. One blocked purpose cannot redirect its budget to another.

A hosted scheduler should drain wallet cash and source receipt history, advance each fee-history stream, bind positive certificates, and only then schedule eligible cycles. Each history call processes a bounded page or transaction. Continue reconciliation and custody-result retrieval while new signing/broadcast is paused. This change supplies those private methods; authenticated hosting, scheduling and operational alerting are not deployed.

Audit writer `sol-rewards/0.4.0` preserves prior reviewed writers and frozen schema 1. History checkpoints, qualification/binding, preparation, signing intent, signature persistence, delivery observations, settlement and bounded failures are durable and unsampled. Settlement events include purpose-linked IDs, outcome, principal, fee, rent, burned units and evidence hash. Raw errors, RPC URLs, custody data and signed bytes cannot enter audit fields. External export, independently controlled checkpoints, backlog monitoring and restore drills remain release gates.

## Verification and release gates

The P5 milestone run passed **249 service tests**, **65 historical claim/cycle tests** and **7 treasury SDK tests**: **321 tests**. Lint and frontend build pass. Root typecheck reports the existing 418 diagnostics versus 426 in the recorded baseline, with no newly normalized diagnostic text. Tests cover real PostgreSQL roles/concurrent connections and signed SDK fixtures for curve/pool, both purposes, legacy SPL and Token-2022, historical sweeps and later payouts, donation/rent separation, duplicate certificate exclusion, zero payouts, same-slot ordering, fixed scan cutoffs, existing official holdings, failed transactions, wrong movements, lost signing/custody/COMMIT responses, send timeouts, frozen holds, expiry cutoffs, unsigned abandonment and atomic settlement/audit/outbox rollback.

Still required before production: the exact official mint, worker public address and managed custody/recovery provider; approved operating limits and fee/rent measurements; hosted authenticated gateway/scheduler; real Phantom and deployed-program lock/payout/buy/burn acceptance; archival RPC qualification, independent audit export/restore tests and a capped canary. The subsequent [frontend check repair](frontend-checks.md) resolves the root typecheck and obsolete React-test blockers; the milestone counts above retain their original evidence. Program upgrades and arbitrary funded-wallet import require separate evidence paths. Recipient locking still does not enforce downstream spending on chain or remove Pump's protocol/upgrade authority.

Primary guidance: pinned `@pump-fun/pump-sdk` 4.1.0 `sdk.ts`/`bondingCurve.ts`, pinned `@pump-fun/pump-swap-sdk` 2.1.0 `offlinePumpAmm.ts` and quote functions, [Pump fee sweeps](https://github.com/pump-fun/pump-public-docs/blob/e244b35ba70864c029411e81ed1bbd4dee4d2926/docs/instructions/SWEEP_FEES.md), [PumpSwap V2](https://github.com/pump-fun/pump-public-docs/blob/e244b35ba70864c029411e81ed1bbd4dee4d2926/docs/instructions/PUMP_SWAP_TRADE_V2.md), [Solana finalized transaction data](https://solana.com/developers/docs/rpc/http/gettransaction), [block data](https://solana.com/developers/docs/rpc/http/getblock), and [token burn](https://solana.com/developers/docs/tokens/basics/burn-tokens). Dependency versions, IDL identities and the package lock are unchanged.
