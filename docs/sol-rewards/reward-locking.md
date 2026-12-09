# Reward locking and administrator authorization

Status: required design and acceptance contract. The [P2 implementation](p2-implementation.md) supplies tested builders and verifiers; it does not establish that hosted or historical launches comply.

## What is being locked

All **creator rewards attributable to each supported new coin** on its Pump bonding curve and canonical PumpSwap pool must route through that mint's sharing config to exactly:

| Recipient | Basis points |
| --- | ---: |
| `2VxQDDJc5TJr8axa3pnP1SzE6Mko3EcHUvLNrNhh7Nng` | 1000 |
| Configured dedicated worker public key | 9000 |

This includes old-style fees already in creator vaults and newer fees waiting to be swept. It does not mean that Pump protocol fees, LP income, holder-reward distributions, cashback or fees on unrelated third-party pools belong to this system. Disable holder-reward, cashback, mayhem and custom/social recipient choices in the new supported launch policy. Keep legacy unsupported coins outside the automated registry.

The locked 10/90 split covers where creator rewards go. The worker's 15/74/1 downstream allocation remains software/custody policy. Do not label that downstream behavior immutable or trustless. If on-chain spending enforcement becomes a requirement, design the escrow recipient before locking new coins to an ordinary worker address.

## Current protocol evidence

The [official fee-sharing reference](https://github.com/pump-fun/pump-public-docs/blob/main/docs/instructions/CREATOR_FEE_SHARING.md) describes:

1. `create_fee_sharing_config` migrates creator identity to the mint-specific sharing config. Its initial allocation is 100% to the current creator.
2. `update_fee_shares_v2` writes the final recipients and sets `admin_revoked = true`. It is the final share update, not a recurring configuration operation.
3. The [Pump Fees IDL](https://github.com/pump-fun/pump-public-docs/blob/main/idl/pump_fees.json) contains `SharingConfigAdminRevoked`, code 6009, for subsequent share updates.
4. The current documented recipient maximum is 10, not 5. Our policy accepts exactly two unique recipients totaling 10,000 bps.

Use `PUMP_SDK.createFeeSharingConfig` and `PUMP_SDK.updateFeeSharesV2`; do not assume an instruction named `revoke_fee_sharing_authority` must be added. The reviewed IDL's standalone revoke/transfer entries have no account lists; the documented V2 share update is the revocation mechanism to validate.

The IDL also exposes protocol-level admin/CTO operations, and the programs have their own deployment/upgrade authority model. `admin_revoked` is a precise application-admin property, not proof that no protocol authority or upgrade can ever change behavior. Public copy should say: **creator-fee recipients fixed; sharing-config admin revoked**, accompanied by the verified config and transaction.

The [December 9 SDK review](sdk-readiness-review-2026-12-09.md) confirms the SDK documents a protocol-authorized CTO path that can rewrite a sharing config or terminate it for holder rewards. This is a specific remaining protocol trust boundary. The worker's address/custody must be recoverable before locking; ordinary app-admin key rotation cannot replace a revoked configuration's recipient.

## Atomic launch sequence

1. Authenticate the app admin and bind the launch wallet/intent.
2. Reserve a BULL mint and validate the approved policy manifest.
3. Add `create_v2(SOL)`.
4. Add `create_fee_sharing_config`.
5. Add `update_fee_shares_v2([treasury:1000, worker:9000])`.
6. Add the optional bounded first buy after the lock.

Create, sharing initialization and final share update must be in one Solana transaction and in that order. The first buy must occur after the lock so its creator fees use the final recipients. There must be no interval in which a successfully launched coin is publicly tradable with a temporary 100%-creator allocation.

Prefer one create/lock/buy approval when size and compute permit. If not, retain atomic create+lock and request a second bounded first-buy approval. Never fall back to create-now/lock-later. Use verified lookup tables where required; a lookup-table setup transaction is separate from launching and needs its own authorization and funding evidence.

For SOL, use `NATIVE_MINT` and the appropriate legacy token program for the quote; a new create_v2 base mint uses Token-2022. Do not confuse quote and base token programs. Current [creation docs](https://github.com/pump-fun/pump-public-docs/blob/main/docs/instructions/COIN_CREATION.md) say `creator_fee_bps` is ignored for SOL/USDC pairs: the protocol schedule applies. Remove any UI promise that an arbitrary creator trading rate can be set for these launches.

Build final recipients from validated server configuration, not caller-provided addresses. Include quote, recipients, split, worker, official target, policy version/hash, mint and first-buy bounds in the approved intent. Independently decode/validate instructions in the browser and backend. Preserve wallet and mint signatures on exactly the reviewed message.

## Finalized proof required before registration

Verify all of the following from a successful finalized transaction and matching chain state:

- Expected cluster, transaction message, signers and instruction sequence; no unexpected transfer or mutable recipient option.
- Mint account identity, expected token program, decimals and appropriate mint/freeze-authority state. These token authorities are distinct from reward-sharing admin authority.
- SOL quote normalization and expected curve PDA/program owner.
- Sharing config derived from `['sharing-config', mint]`, owned by the expected Pump Fees program.
- Supported V2 layout/version, active status, `mint` equality and `adminRevoked === true`.
- Exactly the two approved addresses, positive shares 1000 and 9000, no duplicates, total 10000.
- `bondingCurve.creator === sharingConfigAddress`.
- If graduated, the canonical SOL pool has the expected base/quote/program owner and `pool.coinCreator === sharingConfigAddress`.
- A durable audit event captures policy/config hash, account evidence, finalized slot, SDK/IDL version and launch signature.

The `admin` field can still contain an address after revocation; a nonzero field alone is not evidence that the address remains authorized. Conversely, an admin UI badge or a submitted transaction alone is not evidence of revocation.

Set `policyVerified` only after this proof. Enable rewards separately after all worker gates pass. Revalidate config and source ownership before every new collection/purchase and upon graduation; pause on mismatch and emit a high-severity event. Record the approved protocol deployment identity/ProgramData slot; a protocol upgrade triggers compatibility review before new signing rather than being silently accepted because the program address is unchanged.

## Endpoint coverage

| Surface on current main | Required treatment |
| --- | --- |
| `publicPumpLaunch` prepare/submit/resume/history/fee-sharing actions | Authenticate and authorize server-side. Route new creation through mandatory policy; remove arbitrary post-launch reconfiguration. Check record ownership on reads/resume. |
| `launchPumpCoin` | Retire new-launch/fee-change mutations or use the same validator and builder. Preserve authorized historical reconciliation. |
| `atomicV1PumpLaunch` and `atomicV1Rewards` | Disable new creation for this rollout. Preserve historical reads/confirmation without permitting a fee-lock bypass. |
| `publicAtomicV1Launch` | Preserve 410 retirement and verify deployment. |
| Agent/example/inscription launch adapters | Inventory every reachable handler and call site; remove stubs or deny unsupported creation. A hidden button is not an access control. |
| Manual claim/buyback and scheduled worker handlers | Verify authorized admin or scoped worker identity before service-role access; enforce pause state and new registry eligibility. |
| Frontend routes | Show policy and role appropriately; backend remains authoritative. |

Use `auth.me()` and an explicit admin-role check for Base44 admin actions, as required by the current platform contract. Bind the connected wallet through a challenge/intent verified by the backend; being signed in as admin does not make an arbitrary submitted public key the admin's wallet. Do not mistake a server-held vanity mint signature for user wallet authentication.

## Acceptance matrix

| Test | Required result |
| --- | --- |
| Unauthenticated/non-admin direct HTTP calls | 401/403 before preparation, records, mint inventory use or signing. |
| Caller overrides recipients, SOL pair, modes or policy version | Reject; never normalize an unsafe request into a silently different financial action. |
| Final share update omitted or fails | Entire create+lock transaction fails; no unlocked new coin exists. |
| First buy appears before final share update | Local validator rejects. |
| Subsequent share update by original admin | Use otherwise valid accounts, signer/payer and sweep prerequisites. Require rejection attributable to revoked authority (expected IDL error 6009), not an unrelated funding/account error. Retain actual program logs. |
| Direct claim or forged recipient list | This coin's sharing-config vault cannot be drained through the single-creator path or paid to substituted remaining accounts. Unrelated old creator-vault balances are not evidence for this coin. |
| Wrong signer, active status, version, owner, curve creator or pool creator | No policy verification or automation activation. |
| Fees before and after canonical migration | Both source paths pay the exact approved recipients; include residual curve fees after graduation. |
| Distribution by a third party | Valid payouts are still indexed and credited once. No recipient signature is required just to receive them. |
| Worker/config drift after launch | Pause new spending, preserve pending reconciliation, log before/after evidence. |
| Old launch already locked to different recipients | Do not relabel or enroll it. Review separately; no assumed authority to change it. |

An offline builder check proves encoding only. Do not report that all production rewards are locked until each registered mint passes the finalized proof and deployed-program negative test. No mainnet signing or lock mutation is part of this plan commit.
