# Pinned SDK dependency review

Reviewed December 10, 2026 for the service lockfile: Pump SDK 4.1.0, PumpSwap SDK 2.1.0, Solana web3.js 1.99.0 and SPL Token 0.4.15. `npm audit --omit=dev` reports 15 affected package entries (8 high, 7 moderate), including inherited findings on SDK packages. Four transitive packages originate these findings. The audit is not clean.

| Dependency | Finding | Observed service path |
| --- | --- | --- |
| `bigint-buffer@1.1.5` | Native conversion buffer overflow; no published fix reported by the advisory | The image installs with `--ignore-scripts` and rejects a native `.node` binary in this package. The SDK uses the JavaScript fallback. Do not rebuild native bindings in the image. |
| `toml@3.0.0` | Parser recursion, resource consumption and prototype pollution | Anchor's workspace helper parses local `Anchor.toml`. This service constructs programs from SDK IDLs and does not call the workspace helper or accept TOML input. |
| `stream-json@1.9.1` | Stream parser/filter resource consumption and assembler prototype pollution | Installed through Jayson. The pinned web3.js imports `jayson/lib/client/browser`, which parses responses with `JSON.parse`; it does not use Jayson's stream server parser. |
| `uuid@8.3.2` | Missing output-buffer bounds checks in UUID v3/v5/v6 functions | Jayson's browser client/request generator uses UUID v4. Service request identities use `crypto.randomUUID()`. No v3/v5/v6 output-buffer call was found in those paths. |

These are dependency and source-path observations, not a guarantee that every indirect call is unreachable. Reassess against the final production image and any dependency or runtime changes. Keep the install-script/native-binding boundary and JSON-only authenticated endpoints. The hosting checks and functional tests do not substitute for this review.

Do not run `npm audit fix --force` on this graph without a separate SDK compatibility change: the proposed fixes include incompatible SDK upgrades and downgrades. The finding set remains tracked for that change. Production activation still requires current dependency review alongside the deployment and live acceptance steps in [hosting.md](hosting.md).

Evidence: the installed lockfile/package source and the npm advisory response. Relevant advisory records: [bigint-buffer](https://github.com/advisories/GHSA-3gc7-fjrx-p6mg), [stream-json assembler](https://github.com/advisories/GHSA-mjw6-4jj6-33hc), [TOML prototype pollution](https://github.com/advisories/GHSA-h895-cgqg-jf52), and [UUID output buffers](https://github.com/advisories/GHSA-w5hq-g745-h8pq).
