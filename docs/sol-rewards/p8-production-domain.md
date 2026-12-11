# Production setup for usebullpad.fun

The production website is `https://usebullpad.fun`. Keep its existing Base44 DNS records. Use the separate hostname `launch.usebullpad.fun` for the private-service HTTPS gateway; its only application route is the authenticated `/v1/launch` bridge. A domain does not provision the Node services, PostgreSQL, persistent mint custody or backups.

## Observed deployment state

On December 10, 2026 (America/Los_Angeles), the root domain returned HTTPS 200, advertised Base44 app ID `6aa8d3c82020abebe308c467`, and served the historical 80% interface. DNS returned Wix nameservers and the root A record `216.24.57.1`. `launch.usebullpad.fun` did not resolve. These are observations, not a request to replace the website's records.

PR #19 is merged. Later main-branch changes added local clearing of retired attempts, prohibited quarantined retirement, and checked SDK availability before reservation. The service workflow then failed three assertions; the browser and hosting checks passed. Preserve those stricter recovery rules while repairing coverage.

## Work order

1. Verify the merged behavior, including SDK-unavailable handling, quota retention for quarantined mints, signed-attempt protection and wallet changes during clearing.
2. Parameterize host setup for `launch.usebullpad.fun`; validate the DNS hostname before writing any secrets. Add a read-only host configuration check that reports bounded failure codes without exposing secrets or enabling execution.
3. Provision the chosen Linux host and persistent storage, import the reviewed configuration, migrate PostgreSQL, populate encrypted BULL inventory, and verify the gateway over HTTPS. Add only the gateway subdomain record in Wix DNS.
4. Connect the existing Base44 app, deploy its bridge and frontend together, and verify the published domain is actually running the new release. GitHub sync and a PR merge are not deployment evidence. Confirm installed frontend SDK dependencies in the Base44 build.
5. Verify current Pump program deployments and frozen lookup tables, review operational limits, complete backups/restore and external audit operations, then approve the first official coin through the admin wallet. Require finalized reward-lock proof before child launches.
6. Pause and reconcile the historical Base44 worker before using the same wallet in the new service. Bootstrap cash history and operating funds; verify collection and both buy-and-burn settlements before scheduled spending.

## External inputs still needed

The server/hosting account, its public address, and authenticated access to the existing Base44/DNS account are not available in the current workspace. The Base44 CLI reports not logged in. No private key, host credential, RPC credential or password belongs in chat. The actual worker public address and reviewed operating limits must be supplied through the secure deployment configuration; the official mint is assigned by the official-first launch flow.

## Completed in this follow-up

Host setup accepts `launch.usebullpad.fun`, rejects unsafe hostname input before creating files, and gives Caddy and the Base44 bridge the same hostname. The new `check-host.js` performs bounded, offline configuration checks for file ownership/permissions, exact environment keys, private endpoint/token agreement, worker identity, wrapping-key agreement, database roles/credentials and TLS certificate/key validity. It never enables execution or reports live production readiness. The [hosting guide](hosting.md) has the exact commands, Wix subdomain instructions and coordinated Base44 Git-sync publish sequence.

Recovery coverage now preserves the merged quarantine restrictions: a quarantined mint keeps its quota slot, signed attempts cannot be retired, unavailable browser SDK code stops before reservation, and saved attempts are cleared only after confirmed unsigned retirement. Fifteen frontend cases cover clearing, wallet changes, changed/signed server evidence, lost responses and storage failure.

Local validation: **339 service tests**, **54 frontend tests**, **69 historical offline contract tests**, **65 historical claim tests**, and **7 treasury SDK tests** passed (**534 total**). Root lint, typecheck and production build passed. The real Chromium SDK launch-review smoke test passed against the merged source. The new host checks were rerun after making their fixture ownership portable to CI; the production CLI still requires UID 1000 ownership. These are local results; real Docker hosting validation is also required in CI, and live acceptance remains separate.

Pump's current creator-sharing documentation still specifies `updateFeeSharesV2` for the final recipient list and admin revocation, with V2 sweeping/distribution for subsequent rewards. The implementation retains that pinned SDK flow and the exact two-recipient 10%/90% policy. The newer documentation permits up to ten recipients; that does not change this launchpad's two-recipient requirement. No economics, chain authorities, live keys or activation flags were changed here.

Relevant references: [Base44 domain management](https://docs.base44.com/Setting-up-your-app/Buying-a-domain-with-Wix), [Base44 GitHub sync](https://docs.base44.com/developers/app-code/local-development/github), [Pump creator fee sharing](https://github.com/pump-fun/pump-public-docs/blob/main/docs/instructions/CREATOR_FEE_SHARING.md), and [Solana lookup tables](https://solana.com/developers/cookbook/transactions/lookup-tables).
