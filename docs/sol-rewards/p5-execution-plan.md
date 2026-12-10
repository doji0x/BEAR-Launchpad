# Historical attribution and worker execution

December 10, 2026. Work continues on `feat/sol-rewards-locking-observability` from `1865a56`.

The implementation order is historical fee evidence, shared cash settlement, restricted collection, and official/source buy-and-burn executors. The fixed SOL policy, two locked reward recipients, separate source budgets and disabled production activation remain unchanged.

## Historical evidence

Reconcile the source's creator vault, AMM authority and canonical WSOL account from archived, finalized signatures. Verify signed transaction identity, invocation ancestry, reviewed SDK event layouts, program deployment identities and pre/post continuity. Maintain a conservative known-fee balance separately from unclassified cash/rent. Only authenticated creator-fee events and actual matching movements add known funds. Distributions consume evidence once, including externally submitted payouts. Unsupported layouts, incomplete archive history and changed deployments stop qualification.

Historical certificates must account for earlier same-transaction certificates without overlap. Positive original evidence remains immutable. Any additional qualification must be derived from independently reverified history and cannot exceed the receipt's actual worker transfer.

## Signed settlement

Freeze a cash reservation and persist the exact approved message before managed signing. Persist signed bytes before any broadcast. A replacement message requires authoritative settlement of the preceding attempt; retries reuse signed bytes. Expired leases and missing RPC responses never release money. A finalized failure charges its actual fee; success separates principal, fees, rent and gross reward credits. Exact history, cash movement, debit entries, reservation state and audit/outbox updates must commit atomically.

## Collection and atomic purchase/burn

Use the existing pinned SDK sweep/consolidation/distribution builder for collection, including zero-current-vault cases. Both purchase purposes derive their target from the source policy. Read and validate the curve or canonical SOL pool, token program/decimals, fee configuration and current deployment; enforce slippage, price impact, principal/fee/rent caps, transaction size and fresh simulation.

The initial purchase executor uses **exact-output buy followed by BurnChecked in one Solana transaction**, with partial fill disabled. This revises the earlier separate-buy/separate-burn plan for these supported routes: failure of the burn rolls back the purchase, so the executor cannot leave purchased tokens waiting for a second transaction. Settlement must still prove the actual purchase amount and quote debit, authenticated burn instruction, unchanged unrelated token holdings and successful finalization. Unknown token extensions or routes are blocked. Existing unrelated purchase lots are not accepted into this executor.

## Validation and release boundary

Add realistic SDK-encoded/signature fixtures and disposable-PostgreSQL tests for success, failure, concurrency, signature/message substitution, history gaps, rent/donation contamination, stale programs, crash boundaries, lost COMMIT responses, duplicate delivery and both funding purposes. Run existing service, claim, treasury, lint/build and typecheck comparison checks. Keep managed production configuration, real-chain/Phantom acceptance, activation and deployment separate from offline implementation. Do not claim unsupported historical eras or unavailable mainnet evidence as verified.
