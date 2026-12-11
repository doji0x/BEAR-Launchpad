# Official-first launch integration

The official token does not exist yet. Reserve its encrypted `BULL` inventory mint before creation and bind that address as the official target. Its own 15% and 74% allocations both buy and burn the official token, with separate accounting. Every later launch inherits the same target after the first launch has a finalized, verified reward-lock proof.

## Implementation sequence

1. Serialize deployment bootstrap in PostgreSQL. Keep the policy template, mint assignment, wallet authorization and audit evidence durable. Concurrent requests cannot choose two official coins. An unsigned, retired attempt may be replaced; an attempt that reached mint signing must be reconciled and cannot be replaced automatically.
2. Add an authenticated launch gateway with server-issued wallet challenges, exact request schemas, actor ownership, replay recovery and separate preparation/signing/broadcast gates. Reuse the existing SDK builder, restricted mint signer and saved-transaction delivery. Never accept policy recipients, program pins or lookup tables from the browser.
3. Connect a Base44 admin-only backend bridge and the Phantom screen. Review the exact transaction independently in the browser before wallet signing. Keep historical routes retired. Preserve request IDs and signed transaction recovery through disconnects and lost responses.
4. Exercise bootstrap races, authorization, tampering, expiry, lost responses, the pinned SDK transaction shape, and existing reward/accounting regressions. Publish on the existing branch.
5. Deploy only after the actual app, database, custody and runtime settings are present. Verify a reviewed admin launch and finalized reward lock before permitting child launches. Keep reward spending disabled until the worker's cash-history bootstrap, operating funding and live receipt acceptance are complete.

## Hosting boundary

The user keeps `WORKER_WALLET` in Base44 app secrets. Do not copy it to source, logs, frontend configuration or chat. Base44 provides Deno serverless functions with a five-minute execution limit and best-effort background completion. The existing PostgreSQL ledger and persistent Node coordinator therefore need an explicitly configured deployment; a Base44 secret alone does not instantiate them. Do not replace transaction locks, unique constraints or durable signing evidence with unverified entity CRUD operations.

The launch mint key is separate from the reward worker key. Production mint inventory requires its own encrypted vault and wrapping provider. The frontend wallet funds creation and authorizes any initial purchase. Token name, symbol, artwork and initial buy remain admin inputs; no coin is created by merely enabling the screen.

## Protocol references

- [Pump creator fee sharing](https://github.com/pump-fun/pump-public-docs/blob/main/docs/instructions/CREATOR_FEE_SHARING.md): create the sharing config, then use `update_fee_shares_v2` to set 1,000/9,000 bps and revoke sharing-admin updates in the atomic creation transaction. Pump's separate protocol authorities remain outside the launchpad's control.
- [Base44 backend functions](https://docs.base44.com/developers/backend/resources/backend-functions/overview): authenticated SDK calls, `base44:runtime` secrets, shared-code deployment boundaries and execution limits.
- [Solana transactions](https://solana.com/docs/core/transactions): transaction atomicity, signatures and blockhash lifetime.

Availability must describe deployed readiness. Local tests and a branch commit do not establish that the published app can create a coin or that a mainnet reward cycle has completed.

## Implementation and validation

Implemented in this branch: migration 012 and scoped grants; official-first reservation/replacement controls; durable server-issued challenges and history recovery; private gateway and mint-signer transports; the Base44 admin bridge; independent browser SDK review and Phantom signing flow; explicit environment-backed encrypted mint custody; and a Compose host package with TLS PostgreSQL, separate role credentials and checksummed migrations.

Local validation: 324 service tests, 39 frontend tests, 69 offline tests, 65 historical claim/cycle tests and 7 treasury tests passed (504 total), plus lint, frontend typechecking and production build. New tests include the official mint's self-targeting policy, competing bootstrap requests, finality-gated child launches, unsigned replacement, private mint signing, lost submit recovery without another wallet signature, server history restoration, quote/tax rejection, Base44 authorization and complete PostgreSQL host migrations.

A real-browser bundle smoke test passes locally using headless Chromium with the browser's own WebCrypto and the pinned SDK. The test waits for the actual asynchronous review result. CI also checks installed Chrome and independently builds the Docker image, connects to PostgreSQL with TLS, repeats schema migrations, exercises the inventory process and validates Caddy configuration. The local environment has no Docker daemon; container validation requires that CI job to pass. These checks do not establish Phantom extension behavior or mainnet acceptance.

Still external to these code changes: an actual host/domain, existing Base44 app authentication and deployment, real worker configuration, supported RPC access, current program pins, frozen lookup tables, production BULL inventory, backup/restore acceptance and external audit operations. The official coin's metadata and wallet-funded creation are supplied through the admin form. Production creation and reward execution defaults remain disabled.
