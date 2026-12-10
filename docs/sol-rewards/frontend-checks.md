# Frontend check repair — December 10, 2026

This follow-up on `feat/sol-rewards-locking-observability` resolves the frontend blockers recorded at P5 commit `de35a5f`. The old baseline contained 418 type errors and a React harness that tried to open the deleted `PublicAtomicV1Launch.jsx` page.

## Changes

- Shared UI wrappers now declare their native React/Radix props and forwarded refs in JSDoc. Button/sheet variants, tab values and the OTP children/render union retain their upstream constraints.
- Optional presentation props, asynchronous admin state, coin-editor fields, the MFA cooldown tuple, request options and headers have explicit types. URL query parameters are serialized explicitly; context/default props preserve their existing behavior.
- Vite environment, injected Phantom and API error types are declared. `UploadPublicFile` remains the runtime endpoint: the installed SDK's dynamic integration proxy supports it, while its bundled declaration still uses `UploadFile`. A narrow augmentation records the documented public-file input/output instead of changing the endpoint or widening the SDK to `any`.
- Typecheck retains `checkJs` and its existing source coverage and excludes; it now uses `noEmit` and includes the ambient declarations. No source-level error suppression was added. Compile-only contracts require invalid variants, props, refs, OTP combinations, upload parameters and wallet options to remain rejected.
- Historical signing/recovery tests mount the retained provider, hook and form in a test-only component. They no longer depend on a deleted public page and do not add an application route.
- New tests mount the current `App`, real router/guards, Phantom provider, launch hook, form and saved-launch status code. They cover all three launch URLs, anonymous/non-admin denial, paused and failed settings, direct-action blocking, duplicate status checks, confirmation persistence, pending/read failures, wallet changes and corrupt saved history. Signing, uploads, mint-key changes and unexpected API requests fail the tests.
- CI checks the proposed revision (the PR merge revision on `pull_request`) with mandatory lint/build/typecheck and frontend tests. The historical base/head comparison matrix was a one-off diagnostic and is removed: an unchanged failing base is not a release check on the proposed code. Diagnostic artifacts remain, and changes to `jsconfig.json` and type-contract tests trigger CI.

## Verification

Run from the repository root with Node 24:

```sh
npm run typecheck
npm run test:frontend
npm run lint
npm run build
node --test tests/atomic-v1/*.test.mjs
node --import ./tests/claims/register.mjs --test tests/claims/*.test.mjs
node --test tests/treasury/sdk.test.mjs
npm --prefix services/sol-rewards test
```

The frontend typecheck has **zero diagnostics**. The frontend suite passes **39 tests** plus positive/negative compilation contracts; the independently installed React harness also passes **33 tests** using only its declared packages. Offline Atomic V1 contracts pass **69 tests**, historical claims/cycles pass **65**, and treasury SDK regressions pass **7**. Lint and the production build pass; the pre-existing bundle-size warning remains.

The full service regression passes **249 tests**, including real disposable PostgreSQL concurrency and signed SDK fixtures. Across the frontend, offline contracts, claims, treasury and service suites, **429 tests pass**; the isolated React run repeats 33 of those tests and is not added to the total.

## Scope and release boundaries

No production package versions, Pump/Solana compatibility locks, reward rules, service transaction logic or database migrations change. The financial service remains disabled. These checks use local fixtures and mocked external boundaries; production hosting, managed custody, the official mint, real Phantom/deployed-program acceptance, operational qualification and the canary gates from P5 remain outstanding.

Typing references: installed React/Radix/OTP declarations; installed Base44 `integrations.js` proxy and `integrations.types.d.ts`; [Base44 platform upload contract](https://github.com/base44/skills/blob/main/skills/base44-platform-integrations-sdk/references/web-spa.md). The platform contract confirms `UploadPublicFile` and identifies `UploadFile` as its retired spelling.
