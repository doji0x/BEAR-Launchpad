# P3: BULL inventory, restricted signing and transaction recovery

Implementation and path review, December 6, 2026. Branch `feat/sol-rewards-locking-observability`, [draft PR #18](https://github.com/doji0x/BEAR-Launchpad/pull/18).

**The P3 service core is implemented and tested locally. Launches and reward spending remain disabled.** No production inventory, KMS integration, database migration, hosted gateway or on-chain transaction was created. Real Phantom integration and the deployed-program acceptance tests remain release gates. The previous [P2 evidence record](p2-implementation.md) is historical; this document records the subsequent changes.

## Review against the agreed plan

| Requirement | Current result |
| --- | --- |
| Every new pair uses SOL | Preserved in the policy validator and reconstructed Pump SDK message. |
| Exactly two locked recipients | Treasury `2VxQDDJc5TJr8axa3pnP1SzE6Mko3EcHUvLNrNhh7Nng` at 1000 bps; configured worker at 9000 bps. Creation, sharing initialization and final update remain atomic. |
| 10/15/74/1 economics | Unchanged. Of total creator rewards: 10% treasury, 15% official-token purchase/burn, 74% originating-token purchase/burn, 1% operations. Worker accounting uses cumulative 15/90, 74/90 and 1/90 of its actual receipts. |
| Burn both purchased tokens | Still required. P3 does not implement or activate either purchase/burn executor. |
| No old BEAR fallback | Official mint and worker public address remain unset. The former BEAR target remains rejected. |
| Exact `BULL` | Enforced before encrypted custody and database registration. Empty inventory returns `BULL_INVENTORY_EMPTY`; there is no random-mint fallback. |
| Hundreds of launches | Actual PostgreSQL tests race 500 unique reservations. This verifies allocation isolation, not RPC/mainnet throughput. |
| Exceptional logs | Custody authorization, replay, rejection, uncertain persistence, signed bytes, submission attempts and observations have bounded durable events. Private payloads remain outside the audit/export stream. |
| Admin locking | P2's finalized verifier still requires the exact two shares and `adminRevoked=true`. This is recipient locking; downstream worker spending and Pump protocol/upgrade authority remain separate trust boundaries. |

Current Pump documentation still identifies `update_fee_shares_v2` as the final recipient update that revokes the sharing-config admin. Local SDK construction and account fixtures are not a deployed-program test of revocation. No claim is made that historical or hosted rewards are already locked.

## Custody and generation

`mint-generator.js` uses Node's cryptographic randomness and OpenSSL-backed Ed25519 derivation. It searches only uppercase `BULL`, has explicit attempt/output limits, yields for cancellation, and reports only aggregate counts. The worker entry point runs in a dedicated process outside Base44 requests. It requires an explicit operator-owned adapter; it does not infer credentials, a database, a wrapping key or an RPC endpoint from environment variables.

`mint-vault.js` seals each 32-byte seed with a separate random AES-256-GCM data key and nonce. Authenticated context binds the domain, version, public mint, opaque handle and managed wrapping-key identifier. The managed-key adapter must preserve that context. Only after durable storage and exact readback verification may the descriptor enter inventory. SQL stores the public mint, opaque handle and encrypted-envelope hash, never the seed or data key.

The reference POSIX file store requires a private real directory, exclusive 0600 files, no symbolic/hard links, bounded contents, and file/directory fsync. Encrypted envelopes are immutable by convention and verified by hash/GCM before signing. Provider errors become bounded codes without raw exceptions or causes. Mutable key buffers are cleared in `finally`; JavaScript/OpenSSL key-object lifetime is not a guarantee of complete memory erasure. Isolated hosts, managed KMS/HSM policies, encrypted volumes/backups and access auditing are still production requirements.

Generator command for an explicitly provisioned deployment:

```sh
node services/sol-rewards/scripts/mint-inventory-worker.js /absolute/operator/adapter.mjs 100000000 10
```

The adapter exports `createInventoryDependencies()` returning `{ vaultWriter, register, close }`. `register` uses the inventory database identity. The generator needs wrapping permission; only the restricted signer receives unwrap permission. No production adapter is included. If envelope storage succeeds but registration fails, the worker stops; reconcile the orphan with the same descriptor instead of overwriting or generating a replacement under its handle.

Measured local sample on Node v24.22.3: 20,000 candidates in 1.650 seconds, approximately 12,122 keys/second. Under the approximate `58^4` search model, the mean is about 934 seconds (15.6 minutes) per match on that process. This is a capacity estimate, not a latency guarantee or a sustained production benchmark. Pre-generate inventory; independently generated candidates can be searched by multiple isolated processes. The sample discarded every candidate and persisted no keys.

## Reservation and signing boundaries

Migration `003_mint_custody.sql` is additive after 001/002. It adds immutable inventory, reservations, signing intents, complete signed transactions and submission observations, plus mutable lifecycle/lease state with guarded transitions. Existing P2 approvals remain readable/verifiable; every new approval requires an unexpired matching inventory reservation.

Reservations use `FOR UPDATE SKIP LOCKED`, a unique mint/request binding and a per-admin advisory lock around quota checks. Defaults permit two outstanding requests, twenty reservations in a rolling day, and a fifteen-minute reservation window; deployment may choose bounded values. `actorRef` must come from authenticated server-side admin identity. These modules are internal capabilities, not HTTP endpoints accepting a caller's identity, policy or key handle.

A returned mint is never returned to available inventory. An admin may explicitly retire an abandoned request only while no immutable signing intent exists. Retirement frees outstanding capacity but retains the mint's permanent request binding and encrypted material. The same request still resolves to the retired mint. A signed or uncertain attempt cannot be retired through this path or silently replaced. Final key deletion and signed-attempt abandonment require a separate reviewed retention/reconciliation procedure.

Signing order deliberately minimizes exposed executable payloads:

1. Reserve the mint; verify the wallet's signed intent; prepare and independently review atomic create+lock.
2. The wallet signs that exact transaction first. The mint signature must still be empty.
3. The restricted signer reloads the immutable approval/reservation/policy, reconstructs the SDK message, verifies the wallet signature and checks the exact original message hash.
4. Fresh finalized reads check vacant mint/config/curve/canonical pool accounts, reviewed deployments, frozen lookup-table contents and blockhash validity. Simulation must succeed. Preparation now also checks vacancy before returning an approval.
5. Commit a signing intent and audit/export event before key access. Every retry that accesses the key records a replay authorization for the same message.
6. Add only the mint signature, verify both signatures, and commit complete signed bytes, their hash, submission state and audit before returning a safe receipt.

The browser never receives the mint key or a service-produced partial signature. The wallet's signature stays unchanged. `resumeApproved` can recover using the saved wallet-signed transaction after a page reload, subject to the same checks. If the final database COMMIT response was lost, a retry returns the already saved transaction identity. No generic signing endpoint exists.

## Submission and recovery

`launch-delivery.js` is separate from custody and cannot read key handles or decrypt mint keys. Broadcast defaults to disabled and requires explicit internal configuration. The future hosted application still has to enforce deployment activation, admin authorization, service authentication and owned-record reads. Reconciliation is available with broadcast disabled.

The sender acquires a fenced lease, verifies the saved bytes/signatures/approval, then reads signature history. Successful submission is recorded as submission only. Successful **finalization** requires the default P2 verifier to independently validate the exact transaction and locked on-chain state before database readiness can change.

| Situation | Result |
| --- | --- |
| DB/audit failure before key access | No key access. Recover the same signing intent. |
| Signature created but signed-row write fails | No broadcast. Re-signing the same Ed25519 message can recover; no message replacement. |
| Lost signed-row COMMIT response | Read the original transaction identity; no second outbox entry. |
| DB/audit failure before network send | No network call. |
| Network send times out or returns an uncertain error | Record `SUBMISSION_UNKNOWN`; inspect history and, while valid, retry only identical saved bytes. |
| Lease expires during network call | Old sender cannot acknowledge. A successor may resend identical bytes; it cannot build a second transaction. |
| Confirmed but not finalized | Wait; do not report completion. |
| Expired hash, missing history, exhausted send budget, program/state drift or finalized failure | Quarantine and retain evidence. Absence from an RPC response does not establish non-execution. |
| Quarantined signature later finalizes successfully | Reconcile without sending and require the full lock proof. |

This implementation deliberately retains **one immutable creation message per mint**. It does not refresh blockhashes or authorize replacement attempts. Signed expiry can therefore require operator investigation, and unresolved signed reservations continue counting against the outstanding limit. This trades availability for a clear recovery invariant. A future replacement-message design needs authoritative history, new wallet approval, an additive attempt schema and its own tests; it must not be hidden inside retry logic.

Fresh program checks reduce stale-signing risk but cannot eliminate a protocol upgrade between the last RPC read and execution. Preserve the distinction between application policy and protocol trust.

## Logs, roles and deployment

New events cover inventory, reservation/preparation, key-access authorization/replay, signing rejection/unavailability, signed-message identity, quarantine/retirement and submission observations. Each source-mint stream remains sequenced and hash-linked. Unknown RPC outcomes use error/unavailable severity; raw provider/SQL errors are never copied into an event. Signing intent and signed bytes are restricted recovery records, not notification payloads or public API receipts.

Apply `custody-grants.sql` after provisioning four distinct NOLOGIN group roles: `sol_rewards_inventory`, `sol_rewards_reserver`, `sol_rewards_mint_signer`, and `sol_rewards_launch_sender`. The verifier remains separate. The receipt writer and public reader receive no custody access. Sender cannot insert lock proofs; database triggers require a matching persisted proof before finalization. Service roles cannot update/delete immutable history.

Infrastructure still must supply separate login identities, TLS, database/backup encryption, encrypted-envelope backup and restore, service authentication, provider timeouts, KMS authorization/audit, archive export/checkpoints, quota monitoring and incident handling. Hash chains do not protect against a database owner rewriting all history. No production infrastructure was provisioned by this change.

## Verification and remaining work

The service tests use actual disposable PostgreSQL, actual pinned SDK message reconstruction and real Ed25519 signatures over a deliberately public deterministic BULL test vector. The test vector is reproducible by everyone, exists only in test helpers, and must never be funded or imported into production. RPC/account/transaction history is simulated; no test launches a token or proves live Pump execution.

Validation includes 500 simultaneous reservations, same-request replay, quotas, key-envelope tampering, file permissions, wallet/message substitution, pre-sign drift, concurrent signing, lost COMMIT responses before/after key access, saved-wallet resume, proof verification, secret-sentinel checks, bounded send retries and stale-lease fencing.

| Local check | Result |
| --- | --- |
| Dedicated service suite | 88 pass; actual PostgreSQL and offline cryptographic/SDK tests. |
| Historical claim/cycle suite | 65 pass. |
| Historical treasury SDK suite | 7 pass. |
| Lint and frontend build | Pass; the preexisting bundle-size advisory remains. |
| Root typecheck | Fails with 418 existing diagnostics versus 426 at the recorded baseline; zero added diagnostic text after line-number normalization. This is not a typecheck pass. |

GitHub CI for code commit [`c61da0930e2ec87daedd7473b70e098b65b1033b`](https://github.com/doji0x/BEAR-Launchpad/commit/c61da0930e2ec87daedd7473b70e098b65b1033b): [SOL rewards](https://github.com/doji0x/BEAR-Launchpad/actions/runs/47664539817), [creator claims](https://github.com/doji0x/BEAR-Launchpad/actions/runs/47664539668) and [treasury](https://github.com/doji0x/BEAR-Launchpad/actions/runs/47664539747) pass. The [historical Atomic V1 workflow](https://github.com/doji0x/BEAR-Launchpad/actions/runs/47664539748) remains red: `react-launch-flow` fails on missing `src/pages/PublicAtomicV1Launch.jsx`; application head/base jobs report 418/426 type diagnostics. Its SDK roundtrip, offline contracts and submit-button checks pass. These match the inherited failures documented in P2; overall repository CI is not green.

Commands:

```sh
npm --prefix services/sol-rewards test
node --import ./tests/claims/register.mjs --test tests/claims/*.test.mjs
node --test tests/treasury/sdk.test.mjs
npm run lint
npm run build
npm run typecheck
node services/sol-rewards/scripts/benchmark-mint-search.js 20000
```

Release gates still open:

1. Official public mint, recoverable worker public address and measured production limits.
2. Hosted admin gateway, service identities and real Phantom tests, including rejection, reload, signature preservation and deferred-first-buy UX.
3. Actual managed custody adapters, inventory backup/restore and immutable audit export/checkpoints.
4. Deployed Pump second-update rejection and exact two-recipient payout evidence; reviewed live program pins and funded/frozen lookup tables.
5. P4 verified source-specific creator receipts; P5 purchase reservations and both burn executors; P6 operational monitoring/recovery; P7 capped release evidence.
6. Historical repository CI defects described in the P2 record. This work does not restore retired launch routes to satisfy an obsolete test harness.

Primary references rechecked December 6: [Pump creator fee sharing](https://github.com/pump-fun/pump-public-docs/blob/main/docs/instructions/CREATOR_FEE_SHARING.md), [Pump coin creation](https://github.com/pump-fun/pump-public-docs/blob/main/docs/instructions/COIN_CREATION.md), [Solana partial signing](https://solana.com/developers/docs/core/transactions/partial-signing), [Solana sendTransaction](https://solana.com/developers/docs/rpc/http/sendtransaction), and [Node 24 cryptography](https://nodejs.org/docs/latest-v24.x/api/crypto.html).
