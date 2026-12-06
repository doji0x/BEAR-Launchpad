# Exact BULL mint suffix

The user selected the exact case-sensitive suffix `BULL` on December 2, 2026.

The [P3 implementation record](p3-implementation.md) now documents the tested service core, capacity sample and remaining custody/gateway/Phantom acceptance gates. This specification does not imply production activation.

## Feasibility

Solana public keys use Base58. The alphabet excludes lowercase `l`, so literal lowercase `bull` cannot appear as a mint suffix. `BULL` uses valid characters. The primary [bs58 implementation](https://github.com/cryptocoinjs/bs58/blob/master/src/cjs/index.cjs) contains the alphabet used by the encoding.

Pump [create_v2](https://github.com/pump-fun/pump-public-docs/blob/main/docs/instructions/COIN_CREATION.md) accepts a new mint account as a signer. The mint keypair may be generated in advance and supplied to the SDK. A vanity suffix is obtained by generating valid random keypairs until the encoded public key matches; it cannot be appended or assigned after creating the token. The suffix is cosmetic and does not prove a mint belongs to this platform.

A fixed four-character suffix has an approximate search space of `58^4 = 11,316,496` trials under the usual near-uniform suffix model. Actual time varies with hardware and the generator. Benchmark locally before choosing capacity or latency targets; do not promise instant generation on a browser/mobile device.

## Recommended model

Pre-generate a bounded inventory in an isolated worker using cryptographically secure randomness and reviewed Ed25519 key generation. Verify the public key from the private key and verify `.endsWith('BULL')` before accepting an entry. Do not buy untrusted vanity private keys or reduce seed entropy to accelerate search.

These are **one-use token mint keys**, not worker wallets holding rewards. There is still one managed reward worker initially. The existing frontend-generated mint-key flow must be adapted deliberately; it cannot simply receive a new mint address while continuing to sign with the old browser key.

Store encrypted mint secrets in a dedicated vault or sealed inventory store; the database contains the public mint, opaque key handle, suffix, lifecycle and reservation metadata. Production key generation and signing occur outside the short-lived Base44 request handler. No secrets are stored in app entities, source control, logs or public APIs.

## Reservation lifecycle

```mermaid
stateDiagram-v2
    [*] --> Available
    Available --> Reserved: authenticated launch request
    Reserved --> Retired: abandoned before any signing intent
    Reserved --> Prepared: bind wallet and policy hash
    Prepared --> Signed: exact message validated
    Signed --> Finalized: creation and lock proven
    Prepared --> Quarantined: uncertain attempt
    Signed --> Quarantined: unknown submission
    Quarantined --> Finalized: reconcile original attempt
    Quarantined --> Retired: no signing intent exists
```

Database uniqueness and atomic reservation ensure a mint cannot be assigned to two launches. The implemented reservation discloses the mint immediately, so it has no return-to-available transition. Rate-limit reservations, cap outstanding allocations per administrator, and reject invalid requests before consuming inventory. Explicit retirement before a signing intent exists frees outstanding capacity but never reuses the mint. Signed retirement/deletion remains a separate release procedure.

Lease expiry is not enough to recycle a mint that has been disclosed, prepared or signed. Such mints stay bound to the same launch while the saved messages/signatures are reconciled. If safely abandoned, retire them rather than reassigning them to a different user. Check chain account existence before preparation; quarantine unexpected occupancy or conflicting history.

When inventory is empty, show a clear waiting state and replenish it. Do not silently fall back to a non-BULL address. Record generation rate, available/reserved/quarantined counts and exhaustion alerts without exposing secrets.

## Wallet and signing flow

1. Authenticate the admin and verify the launching wallet's challenge/intent; bind wallet, mint, metadata, quote, recipients, policy hash and purchase bounds to the reservation.
2. Build and validate one atomic create+lock message, plus first buy if it fits.
3. Phantom supplies the required payer/creator signature on the reviewed message, leaving the mint signature empty. Reject a rebuilt/changed message.
4. The restricted mint signer verifies that wallet signature and fresh chain/program state, commits the signing intent, then adds only the mint signature. Verify both signatures and preserve the wallet signature exactly. It is not a general wallet signing API.
5. Save the complete signed transaction and identity before broadcast. Recovery uses the same mint and saved attempt; refresh does not reserve another mint or create another purchase. P3 does not automatically refresh an expired blockhash; uncertain signed attempts remain quarantined for reconciliation.
6. After finalization, verify token authorities and the fee lock independently. Retire/delete mint signing material only after the recovery and retention policy is satisfied.

A mint account signature creates that account; it is distinct from token mint authority, freeze authority, metadata authority and reward-sharing admin authority. Verify the actual authority fields after launch rather than assuming that possessing or deleting the mint key changes them.

## Tests and rollout gate

- Reject invalid suffixes including lowercase `bull`; require exact `BULL`, not case-insensitive matching.
- Verify generated private/public correspondence without exporting secret bytes in test output.
- Demonstrate supply generation, encryption/decryption and backup/recovery in a non-production inventory.
- Race many reservations and prove no mint reuse or duplicate signing across launches.
- Test user rejection, page reload, expired blockhash, unknown send result, empty inventory and unexpected existing mint account.
- Verify Phantom signs the reviewed message and all necessary signatures remain valid.
- Prove create+lock remains atomic with vanity mint signatures and transaction-size fallback.
- Search logs and public responses for test sentinel secrets; no secret or executable partial transaction appears outside its intended protected delivery/outbox path.

No production vanity key was generated or committed. P3 supplies the generator and encrypted-store interfaces, with a local sample of about 12,122 candidates/second (approximately 15.6 minutes per BULL match on average under the four-character model). Pre-generation is required; latency varies. Tests derive a deliberately public deterministic BULL signing vector, never a production inventory key. Managed provider integration, encrypted backup/restore and actual Phantom testing remain gates.
