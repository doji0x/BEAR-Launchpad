# P4 payout verification, collection preparation and history recovery

Updated December 8, 2026 (America/Los_Angeles). Same branch: `feat/sol-rewards-locking-observability`, [PR #18](https://github.com/doji0x/BEAR-Launchpad/pull/18).

This record describes the **P4 payout-observation core**. The [funding-controls follow-up](p4-funding-controls.md) adds conservative certificates for creator fees swept and distributed in the same transaction. Full historical funding attribution and cash reservations remain open; neither increment enables collection, purchases, burns or launches. The code has no production signing connection, hosted scheduler or automatic submission entry point. No production database migration or financial transaction was performed.

## Review against the approved path

| Requirement | Result in this increment |
| --- | --- |
| SOL only; exact BULL suffix | Preserved. Indexing is bound to the immutable, verified launch registry. |
| Treasury `2VxQDDJc5TJr8axa3pnP1SzE6Mko3EcHUvLNrNhh7Nng`; 1000/9000 bps | Rechecked against the current finalized lock, SDK instruction accounts and authenticated payout event. |
| 10/15/74/1 allocation; both targets burn | Unchanged. Actual worker payouts feed the existing cumulative 15/90, 74/90, 1/90 allocation calculation. These allocations are held, not spendable. No purchase/burn implementation is claimed. |
| Official mint and worker custody | Still unset in the production policy. No prior BEAR target is substituted. |
| Admin locking | Existing P2 proof remains mandatory. Current state and program deployment pins are checked again during successful history verification. No new sharing edit or admin unlock route. |
| Hundreds of launches | Each mint has its own source, cursor, immutable evidence and cumulative accounting even when the worker address is shared. |
| Exceptional logging | New durable page, payout, checkpoint, verification and failure events commit with the corresponding state change. No raw RPC errors or signed payloads enter logs. |

## Collection preparation

`services/sol-rewards/src/fee-collection.js` builds an **unsigned** transaction using the pinned Pump SDK 4.1.0:

1. Validate the launch policy and current SOL mint/curve/sharing configuration/pool against the three saved program deployment pins in one finalized bank snapshot.
2. Sweep the curve creator-fee bucket, including after graduation. This instruction is retained even when the observed bucket is zero, to avoid a race with newly accrued fees.
3. If the canonical graduated pool exists, sweep its creator bucket and consolidate its creator vault into the Pump creator vault.
4. Distribute to the fixed two recipients.

There is no `vaultBalance === 0` early return. A fully burned mint may still have unpaid rewards: collection/receipt reads allow zero remaining supply, while new-launch proof still requires positive supply. A completed curve without a canonical pool pauses with `MIGRATION_IN_PROGRESS`. The builder uses the pool's verified `coinCreator`, checks priority-fee limits, requires any supplied lookup tables to be frozen/active/warm, enforces 1232 bytes and requires a successful bounded simulation. It never drops a sweep or splits a partially collected transaction to make it fit. A snapshot is not a reservation of future chain state; the eventual signer must refresh checks and preserve exact saved-message recovery.

The native path deliberately uses the SDK's SOL distribution instruction; permissionless V1 and V2 distributions are both supported by the verifier. No rent, simulation estimate, accrued bucket or intermediate consolidation is credited as worker income. Before sending, the future executor must reserve actual transaction costs and account funding from operations and persist the signed bytes. This increment does neither.

## What a payout proof establishes

`reward-proof.js` fetches the exact signature with finalized commitment and the supported transaction version. It verifies the outer Ed25519 signatures, expected slot and launch boundary, and uses historical loaded addresses rather than fetching today's lookup table contents.

The verifier then checks:

- The current verified lock and exact deployment pins; a transaction cannot be attributed to a pin deployed at or after its own slot.
- The real Pump distribution instruction and its exact SDK-derived mint, curve, sharing configuration, creator vault, programs and recipient accounts.
- A complete runtime invocation trace matched to structured outer/inner instructions and their stack depths. A caught failed CPI, including one which emitted an event before failing, cannot create a credit.
- Exactly one correctly scoped Anchor CPI distribution event, its event authority and canonical encoded data, including the source/configuration/recipients.
- Actual successful System Program transfers from that source vault to each recipient. A worker balance increase, log string or event total alone is insufficient.

The proof records treasury and worker transfers separately, the event's reported total and any one-lamport two-recipient remainder. It never invents gross fees by dividing the worker receipt by 0.9. Amounts remain u64/decimal-string/BigInt, including beyond JavaScript's safe-number range. Zero worker payouts retain distribution evidence without creating a receipt credit. Multiple distribution invocations in one transaction have different canonical paths.

Missing inner instructions, stack depths, necessary logs, truncated traces, different recipients, altered deployments or unavailable finalized transactions pause verification. There is no balance-delta fallback. Evidence hashes use stable historical facts, so a later current-state snapshot does not make an identical receipt conflict on replay.

**Trust limit:** signed transaction messages do not cryptographically authenticate RPC execution metadata. Correct finalized/archival RPC responses remain a dependency. The strict transfer/event shapes are tested with SDK-encoded fixtures, not captured successful mainnet distributions. Public archival requests attempted during this work timed out; they are not counted as live validation. Deployed-program acceptance, including real payouts before/after graduation and exact rounding, remains mandatory.

## Funding classification is a separate gate

A correct Pump distribution proves that the source vault paid the worker. It does **not** prove that every lamport in that vault originally came from trading fees. Anyone may send funds to a predictable vault address; WSOL consolidation and account funding also require explicit reconciliation.

Every new proof is therefore fixed to `fundingProvenance: "unverified"` and `spendable: false`, including its public projection. The existing ledger's allocation rows describe held entitlements over observed payouts. They must not be used directly to authorize a purchase or cash reservation. The database constraint disallows marking these proofs spendable through the indexer. The historical single-mint worker is not connected to these records.

The follow-up supplies a narrow certificate for supported same-transaction sweeps in a separate qualified ledger; original payout proofs remain unchanged. Releasing the remaining held funds requires P4 work to independently reconstruct canonical vault inflows from a proven launch baseline, bind creator-fee trade/sweep events to their actual sources, reconcile native/WSOL balances and rent, classify donations/other inflows separately, and derive an eligible amount no greater than the observed payout. Incomplete or mixed unexplained history must remain held. Qualification and any needed accounting adjustments must be new immutable records, never edits to original evidence. Purchase entitlements must be computed from qualified receipts, with explicit treatment of prior held allocations. Only then can the shared-wallet cash/reservation gate authorize P5 spending. This limitation is not solved by an operator checking a box or supplying a balance.

## Durable history and exactly-once accounting effects

`reward-indexer.js` exposes a bounded internal `step({sourceMint, pageSize})` operation. It accepts no caller-supplied payout amount or generic verifier callback.

| Boundary | Behavior |
| --- | --- |
| Initial position | Exact persisted launch signature, not an inferred starting slot. Bootstrap distribution during the launch itself is excluded. |
| Discovery | Finalized signature pages for the mint's sharing configuration, with a saved head and exclusive `before` position. Every page must be ordered, unique and consistent with its boundary. |
| Gap detection | The previous exact checkpoint must appear. Empty/missing/older history before that boundary pauses; a short page alone does not establish completion. |
| Restart during pagination | Saved items and the next page position survive. No payout credits are applied until the scan connects to the prior checkpoint. |
| Application | Oldest discovered transaction first; its full transaction must agree with the listed slot and success/failure status. Failed transactions are recorded without a payout. |
| Commit | Distribution proof, unique receipt, allocation rows, durable audit/outbox and history result commit together. The checkpoint advances to the saved head only after every item in that window is resolved. |
| Concurrency | Row-locked revision comparison rejects stale same-source workers. Independent coins can progress concurrently. A revision is an optimistic fence, not a lease authorizing money movement. |
| New arrivals | Transactions newer than the saved scan head are picked up in the next scan. Same-slot ordering uses signatures, not `slot + 1`. |
| Uncertain database commit | Retry from saved state. Unique receipt identity prevents a second credit, including when the first COMMIT succeeded but its response was lost. |

The scanner deliberately fails closed when a provider omits the anchor. It cannot prove that a malicious provider returned *every* transaction between two signatures; an archival/cross-provider completeness strategy remains a production gate. There is no destructive cursor-reset API. An eventual administrative replay must preserve audit history and receipt identity.

## Persistence and permissions

Apply `004_reward_history.sql` once after 001–003 with the migration owner. Provision the separate NOLOGIN group `sol_rewards_receipt_indexer`, then apply `receipt-grants.sql`. No production migration was applied.

- `distribution_proofs` preserves both actual recipient payouts and bounded canonical evidence. Records are append-only.
- `reward_cursors`, `reward_history_items` and `reward_history_results` separate mutable progress from immutable discovered/resolved history.
- A deferred constraint requires every **new** ledger receipt to have a matching distribution proof in the same transaction. Prior receipts are not retroactively qualified by this migration.
- `reward_sources` exposes only the policy, public intent, deployment pins and verified launch anchor required by the indexer. It omits wallet authorization signatures, approval messages, mint key handles and signed recovery transactions.
- The indexer cannot set `lock_verified`, read custody/approval payload tables, mutate immutable history or sign transactions. Public readers get `public_distributions`, including the explicit non-spendable status.

New financial and history events are allowlisted and unsampled. Missing archive/verification and provider unavailability have distinct bounded codes. Failed audit/proof/outbox writes roll back the credit and cursor. This does not yet supply an exporter, alert destination, scheduler, backpressure controls or independent audit checkpoints; those remain P6 work.

## Validation and next work

The unit tests exercise V1/V2, legacy/v0, historical ALTs, nested/caught-failed CPI calls, multiple payouts, exact large amounts, remainder handling, logs and event forgery, unrelated worker deposits, deployment/lock changes and atomic collection preparation. PostgreSQL tests exercise real role separation, crash/replay, loss of a COMMIT response, pagination/gaps, same-slot arrivals, concurrent workers, independent coins and 200 source histories.

Local checks: **135 service tests, 65 historical claim/cycle tests and 7 treasury SDK tests pass (207 total)**. ESLint and the frontend build pass. The full service run includes the existing 500-coin ledger and 500-reservation tests plus the new 200-coin history test. Root typecheck retains **418 existing diagnostics**, versus 426 at the recorded original baseline, with **no new normalized diagnostic text**. Overall repository CI is not represented as green; the historical Atomic V1 missing-page test and typing blockers are recorded in P3. These fixtures do not establish on-chain payout shape, actual Phantom behavior, a managed custody deployment or an operational service.

Next: complete remaining historical P4 funding provenance and eligible cash reservations; implement P5 saved purchase attempts and both burn obligations; connect production custody, hosting, scheduler and UI; then record P6/P7 archive, restore, fault and capped live-chain evidence. The official mint and worker public address remain required before production policy binding. Recipient locking still does not make downstream worker spending immutable or remove Pump's protocol/upgrade trust.

Sources: [Pump creator-fee sharing](https://github.com/pump-fun/pump-public-docs/blob/main/docs/instructions/CREATOR_FEE_SHARING.md), [Pump SDK 4.1.0](https://www.npmjs.com/package/@pump-fun/pump-sdk/v/4.1.0) (`src/sdk.ts` sweep/distribution methods and `src/onlineSdk.ts` collection ordering in the installed pinned package), [Anchor CPI events](https://www.anchor-lang.com/docs/features/events), [Solana getTransaction](https://solana.com/developers/docs/rpc/http/gettransaction), [Solana signature pagination](https://solana.com/developers/docs/rpc/http/getsignaturesforaddress).

## GitHub evidence for payout-core commit 231eedd3

[SOL rewards](https://github.com/doji0x/BEAR-Launchpad/actions/runs/48123833873), [creator claims](https://github.com/doji0x/BEAR-Launchpad/actions/runs/48123833944), and [treasury](https://github.com/doji0x/BEAR-Launchpad/actions/runs/48123833887) passed. [Atomic V1](https://github.com/doji0x/BEAR-Launchpad/actions/runs/48123833870) retained failures for the already-deleted `PublicAtomicV1Launch.jsx` React fixture and inherited base/head typing errors. Its SDK roundtrip, offline contracts and submit-button checks passed. The funding-controls follow-up has its own check record.
