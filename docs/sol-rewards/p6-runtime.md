# P6: private reward-worker runtime

This follow-up implements a private Node service and durable scheduler around the existing verified reward, cash, execution and environment-custody modules. It does not activate launches or execute against a production wallet. The official mint remains an explicit missing release input. The 10% treasury / 90% worker split and gross 10/15/74/1 allocation are unchanged.

## Implementation contract

1. Host the worker signer separately. Only that process receives `WORKER_WALLET` and the signer database identity. Authenticate requests before parsing their body or accessing the database. Accept an approved attempt UUID, never caller-provided transaction bytes, recipients or spend amounts. Recovery remains available when signing is paused.
2. Persist scheduler cycles before reserving money. The cycle UUID is also the reservation and attempt UUID. Retry the same immutable economics after crashes or lost responses; never replace an ambiguous signed transaction. A fenced wallet lease coordinates replicas, and durable source pagination prevents a busy source from monopolizing the worker.
3. Reconcile finalized worker cash and source reward history before planning purchases. Bind only existing independently verified reward certificates. Wallet balance and fee previews never create spending credit. Existing reservation, signing and delivery checks remain authoritative.
4. Run collection and both purchase/burn purposes through the existing SDK builders. Collection requires an explicit minimum-fee threshold; purchasing requires an explicit bounded principal and independent operations budget. Keep recovery running while new execution is disabled.
5. Provide private authenticated status/wake endpoints, bounded requests and shutdown, explicit configuration and role-specific database connections. Do not automatically apply migrations or inherit an enabled mode from the presence of a key.
6. Test authentication, cross-wallet isolation, response loss, concurrency, lease takeover, stable cycle identity, pause behavior, fair pagination and recovery using disposable PostgreSQL and synthetic chain fixtures. Then run the existing financial, frontend and build checks.

## Remaining release gates

The hosted launch/Phantom flow, separate BULL mint custody, official mint and operating limits, production role provisioning, independent audit export/checkpoints and alerts, backup/restore drills, qualified archival RPC, and real deployed-program acceptance remain required. Private worker hosting alone does not complete those gates. No production migration, signature or broadcast is authorized by this implementation record.

## Implemented processes and privileges

| Process | Credentials and behavior |
| --- | --- |
| Signer | `WORKER_WALLET`, signer API token, RPC and `sol_rewards_worker_signer` database login. Accepts only an existing approved attempt UUID for its configured worker. Signing defaults off; recovery can read an issued result without loading a key. |
| Coordinator | Separate scheduler, receipt, historian, cash, reservation, builder and delivery logins; operator API token and signer client token. Rejects `WORKER_WALLET` in its environment. New execution defaults off. |
| Migration owner | Applies SQL and provisions roles outside these processes. Neither runtime applies migrations, owns the database/schema/tables, or receives mint custody/verifier roles. |

`runtime-config.js` checks both the effective PostgreSQL role and the login behind it. A login that can reset to an owner, acquire signing rights from the coordinator, or acquire mint custody/verifier rights is rejected. Remote database connections use verified TLS; connection-string query parameters cannot override TLS or role options. Each pool has bounded connection/query/statement timeouts.

Apply `011_worker_runtime.sql` once, in a transaction, after migrations 001–010. Provision `sol_rewards_scheduler` as a NOLOGIN group and a dedicated login, then apply `runtime-grants.sql`. Retain all existing grants for the role-specific financial modules. The scheduler cannot read worker approvals, signed transaction bytes or custody signatures, write receipts, change reward locks, or release reservations. Its immutable cycle journal and mutable visit/lease state are separate from the financial ledger.

## Configuration and startup

Copy `services/sol-rewards/config/signer.example.json` and `worker.example.json` into private deployment configuration. Their placeholder public address intentionally cannot start a service. The amounts are examples, not approved operating limits. Set the independently approved worker address, reviewed frozen ALTs, and limits consistent with each registered immutable policy. An unknown official mint must be resolved before registering production sources; it is never guessed from the worker configuration.

The JSON contains environment-variable names, not credentials. Use separate secret files/process environments. The signer file contains `WORKER_WALLET`; the coordinator file must not. Use independently generated 32-byte random tokens encoded as 64 lowercase hex characters for the signer and operator APIs. Do not reuse those tokens. Database URLs have the form `postgresql://user:password@host/database`, with URL-escaped credentials and no query parameters; provide a trusted certificate chain through the host trust configuration when necessary.

From `services/sol-rewards`, deployment commands are:

```sh
node --env-file=/run/secrets/sol-rewards-signer.env scripts/start-runtime.js /etc/sol-rewards/signer.json
node --env-file=/run/secrets/sol-rewards-worker.env scripts/start-runtime.js /etc/sol-rewards/worker.json
```

These are deployment instructions, not commands run against a production environment during development. Both listeners bind loopback. A remote signer needs a private HTTPS reverse proxy; the client rejects plaintext remote hosts, URL credentials, redirects and oversized responses. Keep the operator and signer routes private. The browser is not a client of these APIs. There is no endpoint that changes signing/broadcast mode or accepts an arbitrary transaction, buy target, price, or amount.

| Endpoint | Authenticated behavior |
| --- | --- |
| `GET /healthz` | Unauthenticated liveness only; no wallet/configuration or readiness claim. |
| Signer `POST /v1/sign` | Body exactly `{ "attemptId": "UUID" }`; checks configured worker scope, then invokes restricted signing. |
| Signer `POST /v1/recover` | Same body; recovers a previously issued result. No new signature or send. |
| Coordinator `GET /v1/status` | Source/cycle counts, execution mode, cash cursor progress, and active cycles with a recorded failure. Cursor status does not replace RPC freshness verification. |
| Coordinator `POST /v1/wake` | Body `{}`; coalesces with an existing tick. Does not enable execution. |
| Coordinator `POST /v1/bootstrap` | Body exactly `{ "sourceMint": "..." }`; verified source must use this worker, and the existing empty-wallet opening proof must pass. |
| Coordinator `POST /v1/seed` | Body exactly `{ "signature": "...", "requestId": "UUID" }`; binds an already indexed, finalized isolated operating-seed transfer to the configured worker. No caller amount. |

Authenticated endpoints require `Authorization: Bearer TOKEN`. POST requires JSON, at most 2 KiB, exact fields, no content encoding and no browser Origin. Limits cover headers, uploads, connections and concurrent admitted work. Shutdown stops admission and waits for signing handlers even if their clients disconnected, before ending database pools.

## Scheduling and recovery behavior

The wallet lease has a monotonically increasing epoch. Renewals and writes check owner, epoch and deadline. A new owner cannot be overwritten by an old release. A lease never releases financial cash. An already admitted remote operation can finish after lease loss; persisted cycle/approval identities and the lower-level reservation/custody/delivery checks make that the same attempt, not permission to generate a replacement.

The persisted source cursor walks verified sources for this worker in bounded batches, continuing after restart and wrapping. Receipt-binding visits also rotate durably so a repeatedly failing certificate does not monopolize its source's batch. Wallet cash, receipt indexing and historical fee replay use their existing durable checkpoints. New spending waits for the selected source and wallet to catch up; reservations/signing still check the current finalized RPC head independently.

`tickSeconds` controls the delay between completed bounded traversals. `intervalSeconds` is a separate per-source/per-purpose cooldown after a terminal cycle. The example uses a five-second traversal delay and a 300-second cooldown, with 25 sources per traversal. This avoids accidentally waiting five minutes between small batches. It does **not** guarantee five-minute service for every coin: actual RPC latency, archive catch-up, source count and operations funding require a deployment load test. A historical gap affects its source; a worker-cash gap holds new spending across the shared wallet.

Before a new cycle, the scheduler stores its UUID, policy, purpose and fixed lamport ceilings with a hash-linked audit event in the same transaction. That UUID is reused as the reservation and attempt ID. The active uniqueness constraint prevents a second cycle for the same source/purpose. A lost planning COMMIT response is recovered by reading the active cycle. Signed or ambiguous attempts never receive a new UUID or blockhash automatically.

Collection preview uses the pinned Pump SDK `getMinimumDistributableFee`. That helper includes the unswept curve creator bucket but omits the pool bucket. The scheduler adds the decoded pool's **`creatorFees`** once, never `protocolFees`. The result is explicitly an estimate: rent, concurrent sweeps or simulation failure can change actual payout. The actual collection still uses the existing sweep/consolidate/distribute builder and simulation; only independently verified finalized certificates and cash bindings become purchase credit. Minimum collection size is an efficiency threshold, not proof of income.

Both purchase purposes use cumulative qualified source entitlements, subtract existing reservations and settled principal, and cap the requested principal by runtime and immutable policy limits. The existing reservation module separately enforces operating seeds, fee/rent ceilings, protected unrelated funds, operating floor and wallet-wide daily spend. The official mint always comes from the source's immutable policy; it is not accepted from an HTTP request.

`signed`, `pending` and `blocked` attempts remain eligible for reconciliation while new execution is disabled. The scheduler uses dispatch's own reconciliation before enabled resends, avoiding resetting the delivery retry timer before every resend. The exact persisted bytes are retried. Terminal completion requires a matching settled reservation and settlement record, or a valid unsigned cancellation; a SQL trigger enforces this even if the scheduler calls completion incorrectly.

An expired unsigned approval can be abandoned through the existing restricted expiry module. Signed expiry still requires the existing qualified archive proof. Those operator recovery operations are deliberately not exposed as generic HTTP cancellation endpoints. Unresolved signing intents, unavailable archive bodies, unknown wallet activity and deployment changes remain held for review. The runtime does not bypass those holds to make throughput look healthy.

## Logging and validation

Audit writer `sol-rewards/0.6.0` adds `runtime.planned`, `runtime.waiting` and `runtime.finished`. Existing v1 and schema-2 writer identities through 0.5.0 remain verifiable. Cycle planning/completion and their audit/outbox writes are transactional. Repeated identical waiting reasons do not flood the cycle journal. Financial modules retain their detailed verification/settlement events. HTTP/scheduler console records contain only fixed event/action names, IDs, counts and allowlisted diagnostics; no raw provider error, request body, authenticated URL or key is serialized.

Tests use disposable PostgreSQL, generated fixture keys, loopback HTTP and synthetic finalized chain data. They exercise actual pinned SDK collection and both purchase/burn builders, private environment signing, durable delivery, settlement, 500-source cursor traversal, binding fairness, competing replicas, lost responses, lease takeover, role isolation, paused recovery, retry delay, bounded HTTP and graceful shutdown. This is executable software evidence, not deployed-program or live throughput acceptance.

The completed local run passed **306 service tests**, **39 frontend tests** plus compile-time contracts, **69 offline transaction tests**, **65 historical claim/cycle tests**, and **7 treasury SDK tests**: **486 tests**. Typecheck, lint and the production frontend build passed. The built frontend contains neither `WORKER_WALLET`, custody-table implementation nor the private runtime key-isolation implementation. The complete service run took about 122 seconds; its 500-source metadata traversal test is not a production RPC throughput benchmark.

References: [Pump sweep instructions](https://github.com/pump-fun/pump-public-docs/blob/main/docs/instructions/SWEEP_FEES.md), the installed `@pump-fun/pump-sdk@4.1.0` `src/onlineSdk.ts` fee-distribution helper, `@pump-fun/pump-swap-sdk@2.1.0` pool IDL, [Node 24 HTTP lifecycle and request limits](https://nodejs.org/docs/latest-v24.x/api/http.html), and [PostgreSQL session/role privilege functions](https://www.postgresql.org/docs/19/functions-info.html). Package versions and lockfiles were not upgraded.
