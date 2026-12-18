# Base44 claim, buy and burn

The production rewards workflow is Base44-only. The standalone PostgreSQL service remains in the repository as an earlier implementation and regression suite; deploying it is not required by this worker.

## Entry points

| Entry | Purpose |
| --- | --- |
| `/admin/buybacks` | Admin settings, source enrollment, enable/pause, manual run and receipts |
| `solRewardsWorker` | Authenticated admin API; status and pause work without RPC or signer initialization |
| `Burn Buyback Sweep` | Existing five-minute Base44 workflow; retains its existing activation state |
| `runBurnRewardCycle` | Workflow-authorized runner; selects SOL accounting when `BurnBuybackState.solRewards` exists |
| `BurnBuybackState` | Existing `burn-v1` singleton; shared lease, revision, configuration, source ledgers and saved transaction |
| `SolRewardReceipt` | Admin-only transaction evidence retained independently of the recent dashboard history |

## Connect existing work

Publish the entity definitions, functions/shared modules and frontend together through the app's existing Base44 publish process. The existing workflow still names `runBurnRewardCycle`. Verify that the hosted workflow is active and that the published function version matches the intended revision. A repository merge alone does not prove this.

The current worker uses the existing `WORKER_WALLET` and `SOLANA_RPC_URL` secrets. Status and Pause do not read either secret. No new external server, database, signer service or browser wallet approval is required to run this worker.

In the admin dashboard, verify the official **BULL** mint and review purchase/day limits, minimum claim/purchase amounts, slippage, price impact and operating reserve. The official mint is intentionally not guessed from historical BEAR/Burn addresses. The form's default limits are suggestions until explicitly saved. Saving verifies mainnet, mint authorities, program deployments, the canonical curve/pool, V2 sharing configuration, revoked sharing admin, and the exact two recipients:

| Recipient | Creator reward share |
| --- | --- |
| Treasury `5ZuV8eqkvzYFVEKbLvGBdexL2tFv7E5BCd2HZpjqbdg` | 10% |
| Public key derived from Base44 `WORKER_WALLET` | 90% |

Settings start paused. Existing pending historical claims or unfinished 80/20 cycles must settle before switching accounting. Saving the SOL configuration disables the historical worker and prevents new historical spending actions; historical recovery remains available. It does not rewrite old receipts, import old balances as rewards, or change any on-chain recipients.

Add each existing source coin with **Verify and add coin**. Registration only accepts an existing eligible permanently locked configuration. There is no automatic discovery of unrelated coins. The official coin is enrolled during configuration; its own rewards fund both allocations to that same mint. Configured worker, treasury and official identities cannot be replaced after accounting starts.

Enable automation explicitly after reviewing the saved settings. **Run cycle now** uses the same worker as the scheduled workflow. Pause remains available during a long running request. A transaction already sent can still finalize after Pause; the worker reconciles it without sending a replacement.

## Execution and accounting

1. Acquire the existing global `burn-v1` lease with an exact-record conditional update. Historical and SOL workers cannot own it simultaneously.
2. Reconcile the authoritative saved signature before preparing new transactions. A pending transaction can only be resent using its exact saved signed bytes.
3. Persist the approved attempt intent before signing, verify the enrolled source, and simulate a creator-fee sweep and distribution. Graduated coins include the pool sweep and transfer back to the Pump creator vault. A scheduling preview never credits the ledger.
4. Save the signed message, signature, expiry, transaction limits and source identity in the same conditional update as the financial state, **before broadcast**.
5. At finalized commitment, authenticate the invocation tree and distribution event. Only supported creator-fee sweep evidence qualifies for purchases. Donations, rent and unproven opening balances are held separately.
6. Compute cumulative entitlements using integers: qualified worker receipts × 15/90 for the official coin, × 74/90 for the source coin, and × 1/90 for operations. Fractional carry stays protected. Gross rewards therefore retain the intended 10/15/74/1 split.
7. Buy exact token quantities and burn those quantities in the same Solana transaction. If the burn fails, the buy rolls back. Receipt verification checks actual payment, received units, the burn and unchanged preexisting token holdings.
8. Persist the receipt before applying the conditional ledger update. Recovery reuses matching evidence and credits the saved attempt only once. Failed transactions charge only a proven network fee; expiry releases no purchase as spent.

All source budgets share a worker-wide daily purchase ceiling. A purchase spanning midnight counts against both its preparation day and settlement day to avoid a boundary overspend. Each purchase is also bounded by the per-purchase limit and current source entitlement. Operating reserve, fee/rent ceilings, slippage and price-impact limits are enforced before signing. A wallet deposit can fund operations but cannot grow a purchase budget. Missing operating funds stop new preparation.

The handler budgets three minutes per invocation and at most 12 new transactions, with a ten-minute lease and the platform's five-minute execution limit. It rotates source work fairly and skips claims checked in the preceding five minutes. The five-minute trigger is a scheduling cadence, not a promise to finish every source in every tick; slow finality and large source sets take additional ticks. Enrollment is bounded at 500 sources and the state payload is capped before every commit.

Frozen address lookup tables may be needed to fit a transaction into Solana's 1,232-byte limit. Enter their public addresses in settings; ownership, immutability, activation and account warming are checked. A failed size check or simulation does not broadcast a transaction.

## Recovery and visibility

The dashboard displays source budgets, held funds, the current saved signature, recent claims and burns, and network fees. `SolRewardReceipt` retains older receipts beyond the 30 shown on the dashboard. Base44 function logs include run/attempt correlation, source, purpose, signature, qualified amount, spend, burned units, fee/rent and bounded failure codes. Keys, signed bytes, RPC URLs and raw provider errors are omitted.

An uncertain database save, send timeout, missing transaction history or changed deployment keeps the saved attempt for review. Do not clear `solRewards.pending` to force a retry. Do not delete or duplicate the existing `burn-v1` control record. The worker requires exactly one initialized record and fails closed otherwise.

Held funds are visible but cannot be released into a purchase budget through this UI. Unsupported or conflicting proof requires independent investigation. Program upgrades block preparation/settlement; verify compatibility before refreshing deployment pins while paused and with no pending transaction. If an upgrade affects a pending transaction, its historical proof needs review before changing state.

## Remaining launch boundary and acceptance

The repository's current `solRewardsLaunch` handler explicitly returns `HOSTED_LAUNCH_PAUSED` for creation/signing mutations. This change preserves that behavior. It fixes readiness refresh, unavailable/paused copy, saved-attempt protection, and tests for signed-in launch access. Durable Base44 mint reservation, launch signing/recovery and enrollment after a newly verified launch are separate remaining integration work.

Offline tests cover the Base44 state machine and API authorization, conditional-update races, lost save/receipt responses, paused recovery, daily caps, exact SDK curve/pool purchases and burns, donation exclusion, receipt tampering, and real React controls. They do not establish live Base44 permissions, workflow activation, RPC history availability or a mainnet receipt. Verify those against the deployed app, then review a small explicitly authorized cycle before treating production acceptance as complete.
