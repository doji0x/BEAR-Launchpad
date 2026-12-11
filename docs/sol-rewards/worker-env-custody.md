# Worker signing from WORKER_WALLET

December 10, 2026. The worker key source is explicitly configured as the server environment variable `WORKER_WALLET`, following the project owner's instruction. This replaces the earlier requirement to select an external custody provider for the worker. It does not configure custody for the separate BULL mint inventory, change any reward policy, or activate launches, signing or broadcasting.

Subsequent implementation: the [P6 runtime handoff](p6-runtime.md) adds separate private signer/coordinator processes, authenticated endpoints and the durable scheduler. The tests and outstanding hosting work below describe this earlier custody milestone; P6 records the current integration status.

## Configuration and preflight

The value accepts either a base58-encoded 64-byte Solana secret key or a JSON array of exactly 64 integers from 0 through 255. The derived Ed25519 public key must match the public-key suffix stored in the secret. Seeds, malformed JSON, coerced bytes and mismatched key halves are rejected with a bounded error code. No raw parser or provider error includes the key in logs.

Keep this value in the private worker signer process. Do not expose it through a frontend `VITE_` variable, a public function response, a source-controlled file or an HTTP signing request. Existing environment variables take precedence over Node's `--env-file`; operators must verify the resulting public address matches the intended worker before provisioning its immutable policies.

From the repository root, check a server-only environment file without connecting to RPC/database or signing a transaction:

```sh
node --env-file=/absolute/private/path/worker.env services/sol-rewards/scripts/check-worker-wallet.js
```

If the host already supplies the variable, omit `--env-file`. Output contains only `workerAddress`, `signingEnabled: false`, and `broadcastingEnabled: false`. The checker validates key structure and identity, not balance, funding, deployment readiness or the existence of an approved policy. Never pass the secret itself as a command-line argument. No real deployment key was available in the development checkout; tests use generated disposable keys.

## Server composition

`createEnvironmentWorkerSigner` is an explicit alternative to an external signer, not an automatic fallback. Inject the existing restricted signer PostgreSQL pool and reviewed RPC connection. Require the configured public address independently; never replace a registered worker identity just because a different key was loaded.

```js
import { createEnvironmentWorkerSigner } from './src/worker-env-custody.js';

const signer = createEnvironmentWorkerSigner({
  pool: workerSignerPool,
  connection,
  workerAddress: approvedWorkerAddress,
  env: process.env,
  allowSigning: false,
});

// The existing createWorkerExecutors receives this signer. New signing stays
// disabled until deployment and live acceptance are completed. Recovery is
// available while paused and does not need WORKER_WALLET in that process.
await signer.recoverSigned({ attemptId });
```

The signer accepts only a persisted attempt ID. Existing checks still verify the source policy, exact SDK message, live reward lock/program identities, finalized cash, reservation, fees, simulation and blockhash before signing. Broadcasting remains independently controlled by delivery. This module does not provide a public endpoint or scheduler.

The environment adapter independently binds the worker address, attempt ID, approved message bytes/hash, durable signing intent and frozen reservation. It snapshots caller inputs before awaiting. The signing key stays in the signer closure; the factory does not expose a keypair or private key. Temporary byte buffers are cleared where possible; JavaScript strings, the process environment and native key memory are not guaranteed to be erased. A compromised signer host can use its environment key outside application policy. This is server key custody, not an on-chain spending restriction or a hardware custody service.

## Durable result and recovery

Apply `migrations/010_worker_env_custody.sql` once, in a transaction after migrations 001–009, under the migration owner. Apply `env-custody-grants.sql` after `execution-grants.sql`. No production migration has been performed.

Only `sol_rewards_worker_signer` receives SELECT/INSERT access to `worker_custody_signatures`. It stores the attempt, worker public address, message hash, signature and creation timestamp; it never stores the private key. SQL binds the record to a frozen approved intent, enforces uniqueness, and rejects UPDATE/DELETE/TRUNCATE. Delivery, builder, cash reconciler and public readers cannot read the custody table.

Signing serializes on the existing worker cash lock. A synchronous PostgreSQL commit persists the signature, `worker.custody_saved` audit event and export-outbox record before returning the signature. The event contains an evidence hash, not signed bytes or the secret. Writer `sol-rewards/0.5.0` preserves verification of earlier reviewed writers and frozen schema 1.

| Failure | Behavior |
| --- | --- |
| Invalid/mismatched key | Startup/signing rejected with a bounded code. |
| Missing approval or signing intent | No signature generated. |
| Signature/audit/outbox write fails | No signature returned; the reservation remains held. |
| Commit succeeds but response is lost | Recovery reads the committed signature after restart, even when signing is paused or the blockhash expires. |
| Repeated/concurrent requests | Return the same stored signature for the same approved identity. |
| Missing custody result | Recovery returns unavailable; it never generates a replacement signature. |
| Invalid stored signature | Verification rejects it; funds remain held. |

`recoverSignature` is read-only and verifies the stored signature against the saved message and expected public address. It loads no secret when signing is disabled. Full signed transaction persistence, delivery retries and finalized settlement retain their existing boundaries. Restore custody rows with approvals, intents, cash history and signed transactions; independent backups/export and restore qualification remain required. This change does not make PostgreSQL evidence independent of its owner.

## Verification and remaining deployment work

Tests use disposable keys and real temporary PostgreSQL roles. They cover both encodings, malformed keys, public-key matching, safe preflight output, default signing disablement, keyless recovery, exact SDK transaction signatures, concurrency, tampered inputs, missing intents, lost commits, storage rollback, append-only permissions and corrupt-signature holds.

The completed local run passed 265 service tests, 39 frontend tests (plus compile-time contracts), 69 offline transaction tests, 65 historical claim/cycle tests and 7 treasury SDK tests: 445 tests. Typecheck, lint and the production frontend build passed. The built frontend contains neither the worker-key variable name nor the custody-table implementation. Tests do not exercise a real deployment key or broadcast a mainnet transaction.

The same follow-up corrects new-launch copy to SOL and 10/15/74/1, retaining historical policies. The rewards workflow now runs on every main push and includes root dependency/shared-code changes in pull-request triggers.

Remaining gates: exact official mint and approved worker public address/limits; hosted authenticated gateway/scheduler; separate mint-inventory custody; initial operating reserve; qualified RPC archive; independent log export/checkpoints/alerts and restore tests; deployed-program/Phantom acceptance and a capped canary. The official mint must use a supported Pump curve or canonical SOL pool. No production transaction has been submitted by this work.

References: [Node environment-file loading](https://nodejs.org/docs/latest-v24.x/api/cli.html#--env-filefile), [Node Ed25519 signing](https://nodejs.org/docs/latest-v24.x/api/crypto.html#cryptosignalgorithm-data-key-callback), [PostgreSQL synchronous commit](https://www.postgresql.org/docs/current/runtime-config-wal.html#GUC-SYNCHRONOUS-COMMIT), and the [P5 SDK execution contract](p5-implementation.md).
