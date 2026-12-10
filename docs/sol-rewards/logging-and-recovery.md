# Logging, audit evidence and recovery

Implementation update: [P5](p5-implementation.md) now supplies durable worker attempt/settlement events under writer 0.4.0. Its exact-output buy and BurnChecked share one transaction; the separate burn-pending states below remain a design reference for future routes, not states used by this executor. External export, independent archival checkpoints, alerts and restore acceptance are still required.


Status: implementation contract for the SOL reward engine. The durable journal/outbox, frozen v1 validation, schema v2 diagnostics and held-receipt recovery events are implemented; see the [current handoff](p4-reassessment-and-compatibility.md). External exporters, independent checkpoints, operational alerts and restore drills remain open. Event families below also include planned purchase/burn and cash controls; their presence in this design does not mean those transitions are implemented.

## Three separate data products

| Product | Purpose | Reliability requirement |
| --- | --- | --- |
| Financial ledger and durable audit journal | Authoritative allocations, reservations, actions and chain evidence | Append-only records committed with business transitions. Never sampled. A missing durable record prevents new signing/spending. |
| Operational logs and traces | Diagnose latency, RPC failures, SDK/runtime problems and rejected input | Structured, redacted, correlated; bounded buffering and export retry. Viewer/exporter downtime must not erase authoritative history. |
| Public receipts | Explain verified fees, allocations, purchases and burns | Read-only allowlisted projection from finalized evidence, isolated from private diagnostics and pending executable payloads. |

Console output, telemetry delivery and a queue acknowledgment are not the source of truth. The dashboard must be rebuildable from ledger/audit records and verifiable chain evidence. Chain evidence must be bound to the executing program/configuration; a string that looks like a Pump event is not sufficient.

## Event envelope

Use a versioned schema with explicit allowed fields per event family. Map compatible fields into the [OpenTelemetry logs data model](https://opentelemetry.io/docs/specs/otel/logs/data-model/).

| Fields | Meaning |
| --- | --- |
| `schemaVersion`, `eventId`, `eventType`, `aggregateSequence` | Stable schema, unique event identity, typed action and ordering within a policy/coin/cycle aggregate. |
| `occurredAt`, `observedAt`, `persistedAt` | UTC timestamps; retain the difference between chain time and local observation. Slot is the chain-order anchor. |
| `severity`, `outcome`, `reasonCode`, `retryClass` | Structured classification; do not infer a retry from human-readable error text. |
| `traceId`, `spanId`, `correlationId`, `causationId` | Connect API request, queue job, chain observation and background recovery across process restarts. |
| `cluster`, `sourceMint`, `targetMint`, `policyVersion`, `policyHash` | Identify which coin earned funds and which coin is purchased/burned. These may differ. |
| `launchId`, `receiptId`, `cycleId`, `attemptId`, `jobId` | Stable business identities independent of a short-lived request. |
| `actorType`, `actorId`, `serviceVersion`, `gitCommit`, `workerId` | Who authorized/executed the action and which code ran it. Store minimal identity; public views exclude private actor data. |
| `leaseEpoch`, `idempotencyKey`, `reservationIds` | Explain concurrent ownership, duplicate handling and protected budgets. |
| `signature`, `slot`, `commitment`, `instructionPath`, `programId` | Chain provenance; distinguish submitted/confirmed/finalized/failed/expired. |
| `amountLamports`, `tokenAmountAtomic`, `decimals`, `feeLamports`, `rentLamports` | Exact decimal strings with asset/program identity. No floating point. |
| `messageHash`, `evidenceHash`, `evidenceRef`, `sdkVersion`, `idlHash` | Link protected payload/evidence to the record without dumping it into logs. |

Make fields required according to event type. A generic unbounded `context` object defeats the schema and redaction rules. Preserve unknown protocol errors as typed, bounded diagnostic evidence without granting automatic retries.

## Event catalog

| Family | Events and evidence |
| --- | --- |
| Authorization/policy | `auth.denied`, `policy.validated`, `policy.rejected`, `policy.changed`, `automation.paused`, `automation.resumed`; actor, reason and old/new policy hashes. |
| Mint inventory | `mint.generated`, `mint.reserved`, `mint.released`, `mint.quarantined`, `mint.retired`; public mint, suffix and reservation identity only. |
| Launch | `launch.prepared`, `launch.wallet_rejected`, `launch.submitted`, `launch.finalized`, `launch.failed`; exact message hash, signature and expected recipients. |
| Lock proof | `reward_lock.verified`, `reward_lock.rejected`, `reward_lock.drift`; account hashes and observed versus expected configuration. |
| Rewards | `fees.observed`, `fees.sweep_prepared`, `fees.distributed`, `receipt.accepted`, `receipt.duplicate`, `receipt.quarantined`; source mint/config and actual recipient transfers. |
| Accounting | `allocation.credited`, `budget.reserved`, `budget.released`, `ledger.corrected`, `cash.reconciled`, `cash.shortfall`; linked entries and invariant result. |
| Transactions | `tx.prepared`, `tx.signed_saved`, `tx.broadcast_attempted`, `tx.submission_unknown`, `tx.confirmed`, `tx.finalized`, `tx.failed`, `tx.expired_verified`; no lost distinction between transport failure and execution failure. |
| Purchase/burn | `buy.finalized`, `burn.pending`, `burn.finalized`, `burn.blocked`, `rent.recovered`, `cycle.completed`; actual tokens acquired/burned and original allocations. |
| Infrastructure | `protocol.program_upgraded`, `rpc.degraded`, `indexer.gap_detected`, `queue.backlogged`, `signer.denied`, `audit.export_delayed`, `archive.checkpointed`, `restore.verified`. |

Budget-affecting events must correspond to a real committed ledger transition. Observations/retries can be recorded more than once with their own event identities; they must not duplicate financial credit. External distributions use the same receipt contract as worker-submitted distributions.

## Durable write and send contract

1. Under database locks, validate policy, available budget, cash and operating headroom.
2. Atomically persist reservation, cycle transition, durable attempt and audit event.
3. Build/validate the exact message and request only the approved signature. Record signer decision and policy version. No broadcast at this stage.
4. Persist the signed bytes, signature, message hash and expiry in a restricted outbox; append `tx.signed_saved` before the first send.
5. Broadcast from that persisted outbox. Record each result. A timeout produces `submission_unknown`, not `failed`.
6. Reconcile the existing signature. After successful finalization, commit ledger settlement, chain evidence, audit event and next job together.

The signer and sender need distinct authorization boundaries so a process cannot transmit a signed payload that was never durably recorded. Handle a crash between signing and persistence with a stable signing request ID and recovery policy; do not create a second spendable attempt while a prior outbox/signing outcome is unresolved.

If the durable audit/ledger store is unavailable, stop new signing and spending. Previously submitted transactions may still land; recover them from the outbox/history. Do not invent successful events while storage is down. If only the telemetry exporter is unavailable, retain events in the durable delivery outbox and continue within configured backlog/capacity limits; alert before capacity is exhausted.

## Recovery semantics

| Situation | Action |
| --- | --- |
| Broadcast times out | Keep budget reserved; query/rebroadcast the same bytes as policy permits. |
| Worker lease expires | New worker reconciles the old attempt. Expiry does not authorize a fresh spend. |
| Buy finalized, DB update failed | Replay the finalized receipt idempotently; do not purchase again. |
| Buy finalized, burn failed | Retain the acquired-token obligation. Retry the burn only. |
| Failed transaction charged fees | Record the actual network fee as operations expenditure even though no principal purchase occurred. |
| Blockhash expires | Prove expiry using chain block height and resolve signature/history before releasing funds or constructing a replacement. Incomplete history remains unresolved. |
| RPC providers disagree or omit required evidence | Quarantine and retry/reconcile; never treat absence from one response as proof of non-execution. |
| Wrong recipient/config or cash shortfall | Pause affected new spending, preserve evidence and pending recovery; require a recorded corrective action. |
| Unexpected deposit or token transfer | Classify separately; do not create rewards or automatically burn it. |

Replays rebuild state from immutable evidence. Operator corrections are new reversal/adjustment entries with reason and authority, not edits to original receipts. A manual retry uses the same state machine; no dashboard button may bypass pending-transaction checks.

## Privacy, integrity and availability

Follow the [OWASP logging guidance](https://cheatsheetseries.owasp.org/cheatsheets/Logging_Cheat_Sheet.html) with application-specific allowlists:

- Never log private keys, seed phrases, decrypted mint inventory, authorization headers, session cookies, wallet challenges/signatures used for authentication, API tokens, database URLs or full RPC URLs with credentials.
- Keep executable signed/partially signed transaction bytes only in the restricted recovery outbox, not public receipts or general logs. Log hashes and evidence references. Redact SDK/provider exceptions before export.
- Bound lengths, nesting and cardinality; escape control characters and untrusted metadata. Log the minimum rejected-input evidence needed, not arbitrary request/response bodies.
- Use separate database writer/read roles. Audit appenders cannot update/delete historical events. Public queries use a narrow projection and cannot enumerate private attempts or key references.
- Sequence/hash audit records per aggregate and export signed checkpoints to independently controlled immutable storage. A hash chain alone does not stop an administrator rewriting an entire database; independent checkpoints and access controls are required.
- Encrypt protected evidence, authenticate exports, and audit access to private logs and administrative actions.
- Proposed retention: durable financial evidence for the supported policy/recovery lifetime with archived historical receipts; diagnostic logs initially 30 days and bounded detailed simulation evidence 7 days. Confirm costs and retention before deployment; never expire an unresolved outbox or burn obligation.
- Maintain export cursors and lag metrics, test point-in-time database restore plus archive verification, and rebuild reporting projections. Do not assume the log vendor is the only copy.

## Dashboards and alerts

Operator views must show each mint's lock verification, gross source rewards, actual worker credits, 15/74/1 entitlements, reserved/unspent amounts, pending signatures, purchased-but-unburned tokens, costs, last finalized cursor and actionable pause reason. Provide a cycle timeline and evidence links; distinguish pending from completed and collected from merely accrued fees.

Priority alerts:

- Immediate: policy/recipient drift, unauthorized signing attempt, negative budget/cash shortfall, duplicate-spend evidence, audit integrity failure.
- Time-bound: unburned purchase exceeding its recovery threshold, unresolved signature age, indexer gap, low reserve, empty BULL inventory, backlog and repeated RPC/signer failures.
- Operational: high priority-fee cost, excessive retries, poor quote impact, export lag and archival/restore failure.

Metrics need bounded labels such as stage, outcome, environment and program. Do not use every mint/signature as a metrics label; use indexed audit queries for those high-cardinality dimensions. Sample routine diagnostic traces if necessary, never financial audit events or security/state-integrity failures. Set measured thresholds during canary testing; no guessed SLA is a production promise.

## Required tests

1. Crash at each durable boundary, restart and reconstruct the same final cycle without duplicate allocation or spending.
2. Replay duplicated/out-of-order external distributions and queue deliveries across hundreds of coins.
3. Race two workers, lease takeover, signed-outbox insertion and confirmation ingestion.
4. Lose telemetry export, then lose audit storage separately; verify their different failover behavior.
5. Inject secrets into nested errors, SDK exceptions, metadata and request headers; assert they never appear in any log/export/public response.
6. Inject CR/LF, oversized fields and malformed event payloads; preserve valid structured records and resource limits.
7. Fail a burn after a finalized buy and prove the timeline resumes at burn.
8. Charge network fees on failed transactions and keep principal/reserve accounting exact.
9. Restore database plus archive, verify checkpoints, replay chain history and recover pending obligations.
10. Check dashboard totals against ledger and chain evidence; a green status must not depend on a successful HTTP submission alone.
