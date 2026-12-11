# Hosting the launch and reward services

The Base44 app remains the authenticated frontend and admin bridge. The prepared Compose stack runs PostgreSQL, a launch gateway, separate mint signer, optional reward coordinator and separate worker signer. Only the HTTPS proxy publishes ports. PostgreSQL uses verified TLS; application endpoints bind to loopback. The proxy shares the gateway network namespace, and each private signer shares its caller's namespace. Tokens remain mandatory.

This is a single-host deployment package, not a provisioned server or a high-availability installation. Base44 does not provide the PostgreSQL transaction semantics used by this implementation. Choose a Linux host with Docker Compose, Node 24 and OpenSSL; attach durable storage and configure independent encrypted backups before production activation. Size the host using the workload and RPC limits, not merely token count.

## Prepare on the target host

Run as root or UID 1000. Setup reports `ownershipReady: false` for other users; correct ownership before starting containers. The service containers run as UID 1000. Choose a new private directory outside the repository; setup refuses to overwrite an existing directory.

```bash
node services/sol-rewards/scripts/prepare-host.js /srv/bullpad-private launch.usebullpad.fun
export BULLPAD_PRIVATE_DIR=/srv/bullpad-private
docker compose -f services/sol-rewards/deploy/compose.yaml build
docker compose -f services/sol-rewards/deploy/compose.yaml up -d database
docker compose -f services/sol-rewards/deploy/compose.yaml run --rm migrate
```

Setup creates separate random API tokens, database login credentials, a mint wrapping secret, a private database TLS certificate, and disabled configuration files. It validates the hostname before creating any files and uses it consistently for Caddy and the Base44 bridge. Omitting the hostname retains the unusable `launch.example.invalid` placeholder. It prints no credentials. The migrator creates restricted group/login roles and applies checksummed migrations and grants transactionally. A changed historical migration or conflicting credential stops the run. Runtime services cannot migrate the schema. Do not publish Compose's fully rendered configuration: it contains resolved environment secrets.

The pinned SDK dependency graph still has npm advisories. The [dependency review](dependency-readiness.md) records the affected packages, observed runtime paths and the image's native-binding exclusion. Preserve these controls and reassess the final image before activation; passing functional tests does not mean the dependency audit is clean.

## Fill actual deployment values

Edit the generated files using a secure session on the host:

- `config/gateway.json`: the exact worker public address, operating seed/floor, maximum cycle/daily spend, priority-fee limit, slippage/impact limits, current verified Pump/PumpSwap/Pump Fees deployment pins, and a frozen, active lookup table. Leave `officialMint` null: the bootstrap reserves it. The deployment UUID and policy template become durable on the first reservation; changing economics then requires an explicit migration/review.
- `config/worker.json` and `config/worker-signer.json`: the same worker public address; reviewed scheduler thresholds and lookup tables. Review example amounts before enabling spending.
- Service `.env` files: a mainnet RPC endpoint with historical transaction coverage and adequate quotas. Credentialed RPC URLs stay server-side. `VITE_SOLANA_PUBLIC_RPC_URL`, if set for independent browser review, must be a public/browser-safe endpoint.
- `proxy.env` and `base44-launch-secrets.env`: setup supplies `launch.usebullpad.fun` when invoked as above. Import only the latter's two launch bridge secrets into the existing Base44 app. The worker key is already in Base44 secrets; it is not automatically accessible to this separate Node runtime. If using this deployment's worker signer, configure the same `WORKER_WALLET` privately in `worker-signer.env`. Do not copy it into the gateway, coordinator, source, browser or chat. Alternatively, a separately reviewed Base44 custody adapter is still required to keep the key exclusively there.

Keep `https://usebullpad.fun` and its existing Base44 DNS records intact. In the existing domain's Wix DNS settings, add an **A** record with host **`launch`**, pointing to the chosen server's public IPv4 address. If the chosen host instead requires a CNAME, use its documented target for `launch`; do not put A and CNAME records at the same name. The server must accept inbound TCP 80/443 for Caddy's certificate issuance and HTTPS. Never expose PostgreSQL or the signer ports. The [domain deployment record](p8-production-domain.md) documents the currently observed site and outstanding infrastructure.

After filling the private files, run the offline check as UID 1000 or root:

```bash
node services/sol-rewards/scripts/check-host.js /srv/bullpad-private launch.usebullpad.fun
```

It reports named pass/fail checks and activation flags, exits nonzero for incomplete configuration, and prints no credentials, private paths or provider errors. It checks restricted file permissions/ownership, exact service environment keys, consistent bridge/signer tokens and ports, worker-key public-address matching, wrapping-key agreement, role-specific database credentials and TLS settings, and a matching database certificate/key with more than 30 days remaining. Use plain `KEY=value` lines without quoting, interpolation, inline comments or backslash escapes; percent-encode reserved characters in RPC credentials. Unsupported env formatting fails the check instead of guessing how Compose would interpret it.

`configurationReady: true` only means these local checks passed. The output always reports `productionReady: false` and lists the online and operational checks it cannot establish. It does not contact the chain, sign, broadcast, migrate, activate services, verify DNS, or prove backups and audit export exist. In particular, program pins and lookup-table addresses still need their live verification. Run the check again after each private configuration change.

Mint custody here explicitly uses an independent server-held wrapping key. It is not an HSM/KMS guarantee. The reward worker key is never used to generate or encrypt mint keys. Keep the wrapping secret and encrypted envelope backups recoverable together; losing either makes reserved mints unusable. Do not edit `vaultKeyId` or regenerate setup to rotate keys. Rotation needs an explicit migration and restore test.

## Inventory, launch and acceptance

```bash
docker compose -f services/sol-rewards/deploy/compose.yaml run --rm inventory
```

The default inventory job searches at most 100 million candidates for five exact uppercase `BULL` mints. It may find fewer; inspect its public counts. Search uses CSPRNG entropy, encrypted durable envelopes and database registration; no key or seed is printed. Interrupted jobs preserve registered inventory. The generator clears temporary seed buffers.

After configuration and migrations, start `gateway`, `mint-signer` and `proxy`. For this Git-synced Base44 app, merge the reviewed release to `main`, open the existing app editor, verify its synced preview, and use **Publish** to deploy the `solRewardsLaunch` function and frontend together. A merge alone does not publish production functions or the website. Do not bypass Git sync with CLI resource-deploy commands or create another Base44 app. Verify the published domain serves the new launch screen and authenticated bridge; an HTTPS 200 alone is insufficient. Enable `allowSigning` in the mint signer and the three explicit creation/signing/broadcast flags in the gateway only when dependencies, backups and inventory are ready. Restart the affected services. Legacy creation/edit routes stay retired.

Use the admin launch screen to enter the official coin's name, symbol, image and initial SOL buy. The wallet signs its intent, then the independently reviewed SDK transaction. The transaction creates the coin, sets treasury/worker shares and revokes the sharing admin. A nonzero initial buy must also fit atomically; otherwise choose zero or complete a separately reviewed purchase later. The pinned quote SDK also refuses a nonzero initial buy when the on-chain block-zero tax is enabled; zero-buy creation remains available. No purchase is silently omitted. Check saved status until the transaction is finalized and the reward lock verified. Only then can child launches reserve inventory against that official target.

The official coin's own 15% and 74% allocations target itself. They retain separate budgets. The Pump protocol's administrative authorities remain outside this launchpad's control.

## Reward activation and recovery

Pause the historical Base44 automation and reconcile every outstanding signature before reusing its worker wallet in the new service. Record the cutoff and preserve its receipts; the old and new engines must not spend from the same wallet concurrently. Start the optional `rewards` profile with execution and worker signing disabled first. Complete empty-wallet history bootstrap, explicit finalized operating-seed attribution, receipt indexing, held-history review and a bounded live acceptance cycle. An already funded wallet that fails the empty-wallet proof needs a separately reviewed bootstrap; do not bypass that check. Verify collection, both buy-and-burn paths, final settlement, and cash reservations before enabling scheduled spending.

Creation does not enable the reward worker. `WORKER_WALLET` is read only by the worker signer, which checks the derived public address against configuration. The coordinator cannot access it. Paused status checks continue to reconcile saved transactions. Failed or unknown sends retain their original transaction identity. A signed official bootstrap cannot be replaced automatically; an unsigned attempt can be retired permanently and replaced with a new mint.

Back up PostgreSQL, encrypted mint envelopes, configuration and private credentials separately. Restore to an isolated host with all signing/broadcast flags disabled, verify audit chains and saved signatures, and resume the same request/attempt IDs. Renew the database certificate before its one-year expiry and distribute the replacement trust certificate coherently. External immutable audit export, operational alerts and a verified restore drill remain production acceptance work; local durable outbox records alone are not an independent audit archive.

References: [Base44 functions](https://docs.base44.com/developers/backend/resources/backend-functions/overview), [Base44 Git sync and publish](https://docs.base44.com/developers/app-code/local-development/git-sync), [Wix domain management in Base44](https://docs.base44.com/Setting-up-your-app/Buying-a-domain-with-Wix), [Compose networking](https://docs.docker.com/compose/how-tos/networking/), [PostgreSQL TLS](https://www.postgresql.org/docs/current/ssl-tcp.html), [Caddy reverse proxy](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy).
