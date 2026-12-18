# The Bull Pad

**The Bull Pad** is a Solana launchpad focused on token buybacks and permanent supply burns. Rewards run in Base44 backend functions and its five-minute workflow. The current launch handler deliberately pauses new coin creation; wallet-based profiles, the social feed, saved transaction checks, and supported creator metadata editing remain available.

- **Repository:** [doji0x/BEAR-Launchpad](https://github.com/doji0x/BEAR-Launchpad)
- **Production website:** [usebullpad.fun](https://usebullpad.fun)

## Current Base44 rewards workflow

The [Base44 automation guide](docs/sol-rewards/base44-automation.md) describes the current runtime and deployment checks. `/admin/buybacks` connects to `solRewardsWorker` for existing locked coins, source enrollment, spending limits, pause/resume and verified receipts. The existing **Burn Buyback Sweep** workflow calls `runBurnRewardCycle` every five minutes. After an admin verifies the new settings, that handler uses the Base44 SOL worker; existing historical records stay intact.

Creator rewards are locked to **10% treasury / 90% worker**. The worker divides qualified receipts into **15% of gross rewards for the official coin's buy and burn, 74% for the source coin's buy and burn, and 1% for operations**. Each purchase and its exact burn are one atomic transaction. Deposits and unverified vault balances never increase purchase budgets.

New settings start paused. Saving code, merging a PR, or publishing the frontend does not establish that the deployed workflow and on-chain configuration have passed live acceptance. These changes do not send a mainnet transaction or enable automation.

## Implementation history (external service)

The milestones below document the earlier standalone service in `services/sol-rewards`. Its hosting instructions are historical alternatives, **not prerequisites for the current Base44 rewards runtime**. Its tested chain-verification modules are now shared with the Base44 worker.

The [SOL rewards implementation plan](docs/sol-rewards/implementation-plan.md) specifies the next release: SOL pairs, locked 10% treasury / 90% worker recipients, 15% official-coin buy-and-burn, 74% originating-coin buy-and-burn, 1% operations, exact `BULL` mint suffixes, and durable audit/recovery logging. It supersedes the earlier 80/20 target for new development. The [implementation handoff](services/sol-rewards/README.md) covers the P1 ledger/audit foundation, P2 atomic locking/verifier, P3 encrypted BULL inventory, restricted signing and saved-transaction recovery, and P4 payout verification/history recovery. Legacy creation and reward-edit routes return 410 on this branch; saved status checks remain. The [P3 implementation and path review](docs/sol-rewards/p3-implementation.md) separates tested code from the remaining custody, live-chain, gateway and wallet gates. The [P4 path review](docs/sol-rewards/p4-implementation.md) records the unsigned collection builder, payout proofs, durable history cursors and the remaining funding-provenance/cash-reservation gate. [Conservative funding controls](docs/sol-rewards/p4-funding-controls.md) separately qualify supported creator-sweep fees while retaining unknown funds and rent as held amounts. Unsigned shared cash reservations are implemented; financial activation remains disabled; the historical worker described below has not been migrated. This branch has not been deployed.

The [December 9 SDK and readiness review](docs/sol-rewards/sdk-readiness-review-2026-12-09.md) records current package/IDL/runtime differences, a reproduced short-pool decoder issue, logging gaps and the ordered remaining work. It includes read-only mainnet configuration evidence and 153 passing service tests; it does not establish live launch, payout or burn acceptance. The [implementation follow-up](docs/sol-rewards/p4-reassessment-and-compatibility.md) fixes reviewed pool/layout decoding and audit compatibility and adds durable held-reward reassessment. Its December 9 run passed 173 service tests plus 72 historical regressions. The [December 10 cash follow-up](docs/sol-rewards/p4-shared-cash-reservations.md) adds finalized worker history, exact reward-to-cash binding, explicit operating seeds, shared reservations and durable denial/recovery events. That milestone passed 206 service tests plus 72 historical regressions. The [P5 implementation](docs/sol-rewards/p5-implementation.md) adds historical fee attribution, signed transaction settlement, collection and both atomic buy-and-burn executors. The [frontend check repair](docs/sol-rewards/frontend-checks.md) closes the historical typecheck and obsolete React-test failures.

The [worker signing follow-up](docs/sol-rewards/worker-env-custody.md) adds server-side `WORKER_WALLET` support with exact public-address checks, durable signature recovery and separate signing/broadcast gates. The public new-launch descriptions now reflect SOL and 10/15/74/1; the rewards workflow also covers every push to main. Production integration and live acceptance remain pending.

The [P6 runtime follow-up](docs/sol-rewards/p6-runtime.md) adds separate private signer/coordinator processes, authenticated operator endpoints and a durable scheduler with fixed cycle identities, fenced wallet leases and fair source/binding traversal. It retains disabled execution defaults and the existing verified cash, signing and settlement boundaries. The public launch gateway, mint custody, external audit operations and production acceptance remain pending.

The [P7 official-first launch integration](docs/sol-rewards/p7-live-launch.md) adds the authenticated Base44 gateway, server-issued wallet challenges, independent browser SDK review, restricted mint signing and recovery. The official token is reserved from encrypted `BULL` inventory before creation; later launches require its finalized reward-lock proof. The [hosting guide](docs/sol-rewards/hosting.md) includes a private Compose deployment, TLS PostgreSQL, role-scoped migrations and separate custody processes. Hosting, Base44 linkage, real configuration, frozen lookup tables and live acceptance are still required. No official coin or production key was created by these code changes.

The [production domain follow-up](docs/sol-rewards/p8-production-domain.md) records `usebullpad.fun`, the planned `launch.usebullpad.fun` gateway, recent merged recovery changes, and the remaining deployment work. Host setup now accepts the gateway hostname and includes a read-only configuration check. The live website still required a verified Base44 publish when inspected; repository merges and offline test results do not establish production readiness.

## Historical launch and reward model

The historical model allocates **80% of each launched coin's creator rewards to buying back that coin's own token**, then permanently burns the purchased tokens. The remaining 20% is retained in the treasury. This is a reward allocation, **not an 80% burn of the initial token supply** and not a trading tax. The historical launch UI described native-token pairing through pump.fun; historical pair support depended on the selected asset and protocol configuration. New development follows the SOL policy above; historical records retain their original policy.

Buybacks and burns do not guarantee price appreciation, liquidity, or a coin's survival.

### Historical controls and current launch boundary

- Historical 80/20 records and recovery remain under **Historical buybacks and recovery** in the admin dashboard. They load only when opened.
- New SOL automation requires a verified, permanently locked two-recipient configuration for each enrolled coin. Registering a coin checks its existing lock; it does not alter its recipients.
- `/launch-coin` accepts signed-in users. `/launch` and `/atomic-v1` redirect through that sign-in guard. Historical launch status is admin-only. The current `solRewardsLaunch` backend rejects creation/signing mutations with `HOSTED_LAUNCH_PAUSED`.
- Base44 mint reservation, durable launch signing/recovery and automatic enrollment from a successful new launch still need integration before that launch pause can be lifted. Do not infer those capabilities from the standalone service or an enabled rewards worker.

## App features

- **Coin launch:** `/launch-coin` shows readiness, paused/unavailable states and saved transaction checks for signed-in users. Refreshing readiness also retries saved history. Creation stays disabled until the backend supplies verified launch readiness.
- **Admin V1 console:** `/admin/v1-launch` preserves authorized historical status access. New V1 creation/signing is retired on this branch.
- **Reward operations:** `/admin/buybacks` exposes the Base44 multi-coin worker, exact per-source budgets, held funds, transaction receipts, settings and pause/resume controls. Historical escrow recovery remains available separately.
- **Creator metadata editing:** `/edit-coin` supports authorized updates for eligible launches using the launching wallet's signed request. Served metadata changes do not rewrite immutable chain history or force external caches to refresh.
- **Community:** Wallet-based profiles and a social feed are available at `/profile/:wallet` and `/feed`.

Legacy inscription and verification tools remain in the repository, but they are not the launchpad's primary positioning. The current launch form uses uploaded artwork rather than an inscription source.

## Reward accounting and safety

The existing reward cycle budgets purchases from eligible, finalized, mint-specific reward receipts, never from the wallet's total SOL balance. Deposits, historical wallet funds, pooled creator rewards, and reclaimed rent must not increase the purchase budget. Network fees and account rent use a separately funded operating reserve.

The current worker claims rewards in one transaction, then purchases and burns each allocation atomically. The historical worker used separate claim, purchase, burn and optional cleanup transactions. Both preserve pending signatures for recovery. The current Base44 worker stores signed bytes and source accounting in one conditional entity update before submission, then waits for finalized receipt proof before crediting or spending a budget.

Detailed operational documentation:

- [Creator reward claims](docs/creator-reward-claims.md)
- [Reward-funded cycle and recovery](docs/reward-funded-cycle.md)
- [Native V1 signing](docs/atomic-v1-native-signing.md)

Some operational documents retain historical Burn naming and mint addresses; verify them against current configuration before any mainnet action.

## Architecture

| Layer | Implementation |
| --- | --- |
| Frontend | React, Vite, React Router, Tailwind CSS |
| Data and authentication | Base44 entities and authentication |
| Server | Base44 backend functions and workflows |
| Blockchain | Solana mainnet, pump.fun and PumpSwap SDKs |
| Wallet | Phantom for user-approved actions; configured admin signer for server-signed operations |

Frontend code lives in `src/`, backend functions in `base44/functions/`, shared server logic in `base44/shared/`, and workflows in `base44/workflows/`. Routes are defined in `src/App.jsx`.

Historical backend names such as `BurnRewardCycle`, `BurnBuybackState`, and `runBurnRewardCycle` remain intentionally unchanged. Renaming the repository does not migrate stored data or change on-chain authorities.

## Development

Install dependencies with Node.js and npm, then use the Base44 CLI for the linked backend and frontend:

```bash
npm ci
base44 dev
```

Use `npm run dev` only for frontend work against an already hosted backend. Use a Base44 environment linked to this application for authentication, stored records, backend functions, and workflows. Configure credentials securely in app secrets; never commit wallet private keys, RPC credentials, GitHub tokens, or AI API keys.

Current rewards use `SOLANA_RPC_URL` and `WORKER_WALLET`. Historical features use `ADMIN_MINT_WALLET_SECRET_KEY` and `MINT_WALLET_SECRET_KEY`, plus credentials for optional Astra and legacy inscription tools. Mainnet operations require correctly configured RPC access, authorized signers, and sufficient operating funds.

Available checks:

```bash
npm run lint
npm run typecheck
npm run test:frontend
npm run build
```

For the existing mocked claim/cycle regression suite, see the Node version and instructions in [reward-funded-cycle.md](docs/reward-funded-cycle.md). Local checks do not establish that live mainnet execution or hosted workflow authorization succeeds.

## Operational notes

- Keep the repository name, source links, and any external integrations aligned with `BEAR-Launchpad` after renaming.
- Confirm backend mint configuration and server-side launch authorization before enabling the new launch/reward policy.
- Preserve pending transaction evidence and reconcile uncertain submissions before retrying.
- Metadata endpoints and domains must remain available; external platforms may cache old artwork and metadata.
- No mainnet transaction, reward activation, backend policy migration, or financial guarantee is implied by this documentation update.

## References

- [Solana documentation](https://solana.com/docs)
- [Pump SDK](https://www.npmjs.com/package/@pump-fun/pump-sdk)
- [Base44 documentation](https://docs.base44.com)
