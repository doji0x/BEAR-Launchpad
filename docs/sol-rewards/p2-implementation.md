# P2: atomic SOL launch locking and durable evidence

Implementation record, December 3, 2026. Branch: `feat/sol-rewards-locking-observability`, [draft PR #18](https://github.com/doji0x/BEAR-Launchpad/pull/18).

**Implemented and locally tested; not deployed or enabled.** This extends the [P1 foundation](../../services/sol-rewards/README.md). It does not claim that any real coin has been launched or that a second share update has been rejected by a deployed Pump program. The official mint and worker public address remain unset.

## What the new path enforces

| Boundary | Implemented behavior |
| --- | --- |
| Economic policy | SOL only; exact case-sensitive `BULL`; treasury `2VxQDDJc5TJr8axa3pnP1SzE6Mko3EcHUvLNrNhh7Nng` 1000 bps; configured worker 9000 bps. The separate worker allocation remains 15/74/1 of gross creator rewards. |
| Wallet intent | Signed, domain-separated intent includes wallet, mint, request/nonce, actor hash, policy hash, metadata, first-buy bounds and compute/priority caps. Challenge lifetime is at most five minutes; actor, signature, nonce and acceptance time are checked. |
| Atomic message | Compute budget, `create_v2`, `create_fee_sharing_config`, then `update_fee_shares_v2` with exactly the final two recipients. No create-only fallback. |
| Optional first buy | ATA creation and bounded `buy_v2` follow the final share update and use the sharing-config creator vault. Actual protocol fee recipients must be nonzero members of the current Global account. Pump's protocol buyback recipient is distinct from the official-coin purchase allocation. |
| Size limit | Strict 1232-byte v0 limit. Try create/lock/buy; if oversized, retain create/lock and report `firstBuyDeferred`. If create/lock does not fit, preparation stops. A separate first-buy executor is not implemented yet. |
| Lookup tables | Finalized RPC data, correct owner, frozen authority, active table, warmed addresses; preserve original indices. No arbitrary caller-supplied table can bypass production preparation. Table setup/funding is still an infrastructure gate. |
| Independent review | Server and separate browser module rebuild the expected message. Exact byte comparison rejects extra/reordered instructions, changed accounts/flags, amounts, recipient changes and signers. Browser RPC review checks chain, expiry and actual table contents. |
| Program deployments | Pump, Pump Fees and Pump AMM IDs, upgradeable-loader owner, derived program-data address, deployment slot, and raw program-data hash must match reviewed pins. There are no default production pins. |
| Simulation | Fresh finalized blockhash/context; simulation is mandatory, successful and within the explicit compute cap. RPC errors, missing compute evidence and deterministic failures stop preparation. |

`src/lib/solRewardsLaunchReview.js` is a dependency-injected browser reviewer tested with the pinned Pump 4.1.0 SDK. It is not wired to an active wallet approval flow. The future gateway must supply that pinned graph, locally approved policy/intent, fresh simulation and custody checks. The root historical SDK graph remains unchanged.

## What “admin locked” means

The [official Pump fee-sharing reference](https://github.com/pump-fun/pump-public-docs/blob/main/docs/instructions/CREATOR_FEE_SHARING.md) describes the final V2 share update as the revocation operation. The implementation uses that instruction; it does not invent a separate revoke instruction. Solana's [transaction model](https://solana.com/developers/docs/core/transactions) makes creation and both sharing instructions succeed or fail together.

`verifyFinalizedLaunch` requires a successful finalized v0 transaction, both cryptographic signatures, the exact previously approved message and historical loaded addresses. It then reads mint, sharing config, curve, canonical SOL pool and all three program deployments in **one finalized bank snapshot at or after the launch slot**. It checks:

- Token-2022 ownership, initialized six-decimal mint, revoked mint/freeze authorities and supply bounds.
- Pump Fees ownership; exact mint; active V2 config; `adminRevoked === true`; exactly the approved 1000/9000 recipients.
- Pump-owned SOL curve, sharing-config creator, depth zero and no holder/cashback/mayhem modes.
- On graduation, the canonical SOL pool must preserve base/quote identity and sharing-config creator. An incomplete migration is rejected.
- Reviewed program pins, observed slot, account-state hash and evidence hash.

The former `admin` public key can remain in the config after revocation. The boolean and verified program behavior matter. This recipient lock does **not** make the worker's downstream buy-and-burn spending immutable, remove Pump protocol administrative powers, or remove program upgrade authority. Initial lock proof is historical evidence; P4/P5 must revalidate applicable current state and deployment pins during receipt/spend execution.

## Durable approval, proof and logs

Migration `002_launch_evidence.sql` adds immutable approvals and lock proofs. A separate `sol_rewards_launch_verifier` role can register verified locks; the receipt writer cannot set the readiness flag. The database also rejects setting that flag without a matching persisted proof. Migration 002 fails if older unproven verified flags already exist, rather than grandfathering them silently.

The approval stores the exact unsigned message, wallet authorization/challenge, actor/intent/policy hashes, program pins, complete lookup snapshots, expiry and simulation evidence. Authorization signatures and metadata-bearing messages are restricted records, not public logs. They contain no private keys. The verifier rechecks the saved wallet authorization at its acceptance time, even if later reconciliation occurs after challenge expiry.

Approval, `launch.approved` audit and export notification commit before any approved message is returned. Final proof, `lock_verified`, `reward_lock.verified` and export notification commit together. A failure in any required write rolls back the transition. Verification failures append a bounded `reward_lock.rejected` event and leave the coin unverified. Raw RPC/SQL exception text is excluded from these events.

The journal remains sequenced and hash-linked per source mint, with correlation IDs, policy/message/evidence hashes, slot, event type, severity and outcome. Public projections expose verified signatures/configuration and accounting evidence without actor identity or authorization payloads. Independent archive export/checkpoints and operational alerts remain P6 work.

P2 deliberately allows one immutable creation approval per mint. Repeated requests return the original message; expired approvals cannot silently obtain a new blockhash. P3 must implement the explicit mint reservation/reconciliation lifecycle before replacement attempts, mint signing or submission are enabled. `verifyLaunch` injection exists for controlled persistence tests; production must use the default chain verifier and must never accept a caller-provided proof object.

## Retired bypass routes

On this branch:

- `publicPumpLaunch`: creation preparation/submission, post-launch sharing and deletion return 410. Admin-authenticated historical checks, pending-list reads and status reconciliation remain.
- `launchPumpCoin` and `atomicV1PumpLaunch`: only options/status/history remain; signing/creation calls return 410.
- `inscribeAgentAsset`, `requestAgentFart` and `publicAtomicV1Launch`: return 410. The agent proxy no longer forwards to an older hosted launch endpoint.
- The unified form displays paused availability and fixed economics. Its hook cannot request launch/reward/deletion signatures. Historical status does not establish a verified SOL-policy lock.

This is an intentional deployment impact, not a claim about the currently hosted app. Deploy frontend, handlers, gateway and migrations coherently when release gates are satisfied. Do not re-enable the retired builders with an environment toggle.

## Verification record

| Check | Local result |
| --- | --- |
| Dedicated service tests | 67 pass: actual PostgreSQL role/concurrency/rollback, wallet signatures, real SDK encoding, independent browser review, RPC account fixtures, deployment changes, lookup indices, size fallback and direct handler retirement/auth checks. |
| Historical claim/cycle tests | 65 pass. |
| Historical treasury SDK tests | 7 pass, strict size checks retained. Fixed the fixture's omitted static protocol fee recipients/quote ATAs; SDK 2.0.0 randomly selects buyback recipients, so the previous two-probe intersection was incomplete. |
| Lint / frontend build | Pass. |
| Browser reviewer targeted typecheck | Pass. |
| Root typecheck | Still fails: 418 historical diagnostics versus 426 at the recorded untouched baseline. After normalizing line numbers, no new diagnostic text was added. This is not an overall typecheck pass. |

The suite creates no real BULL mint. Public BULL addresses and chain responses are synthetic fixtures; normal ephemeral Ed25519 keys test signatures separately. Persistence tests label their injected synthetic verifier explicitly. Tests do not prove deployed-program revocation, real payout rounding, hosted authentication, browser wallet behavior or live migration handling.

GitHub verification for code commit `db85d32090062e58956bf110c6a6741dc54a1a62`: [SOL rewards](https://github.com/doji0x/BEAR-Launchpad/actions/runs/47149325081), [creator claims](https://github.com/doji0x/BEAR-Launchpad/actions/runs/47149325375), and [treasury](https://github.com/doji0x/BEAR-Launchpad/actions/runs/47149325098) workflows pass. The [historical Atomic V1 workflow](https://github.com/doji0x/BEAR-Launchpad/actions/runs/47149325076) remains red: its React job references the already-deleted `src/pages/PublicAtomicV1Launch.jsx`, and its base/head application jobs fail the existing root typecheck. The [preceding P1 run](https://github.com/doji0x/BEAR-Launchpad/actions/runs/46924303846) has the same missing-page and typecheck failures. Its SDK roundtrip, offline contracts and submit-button tests pass. Overall repository CI is not green; repair the obsolete React harness and historical typing before release.

Commands from the repository root:

```sh
npm --prefix services/sol-rewards test
node --import ./tests/claims/register.mjs --test tests/claims/*.test.mjs
node --test tests/treasury/sdk.test.mjs
npm run lint
npm run build
./node_modules/.bin/tsc --allowJs --checkJs --noEmit --moduleResolution bundler --module esnext --target esnext --skipLibCheck src/lib/solRewardsLaunchReview.js
npm run typecheck
```

## Remaining gates

1. Select the official mint and dedicated recoverable worker public address, verify custody and complete measured operating/spend limits. Both targets remain unset in repository configuration.
2. Provision the database/service identities, pinned SDK runtime, reviewed live program-data pins and funded/frozen lookup tables. No RPC/key/production database is inferred from local environment variables.
3. Implement P3 encrypted BULL inventory, atomic reservations, restricted mint signer, authenticated gateway and persisted exact-message submission/recovery. Connect browser review and explicitly display any deferred first buy.
4. Run deployed-program negative tests for a second share update and a missing lock instruction, plus real two-recipient distribution evidence, with a concrete approved test transaction and budget. Record signatures, slots and program pins.
5. Implement P4/P5 source-specific receipt collection, spend reservations and both buy/burn paths; complete hosted tests, archive/restore and capped release evidence before activation.
