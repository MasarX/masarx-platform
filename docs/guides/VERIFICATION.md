# Verify the running apps

MasarX QA keeps this guide and the journey map current. A UI change is done when its effect has been observed in the running app. Choose a journey that exercises the affected role and behavior. Check the resulting state, such as a scoped shipment list or a scan that persists after reload, and link the tested commit and run evidence on the issue.

Once the change is on DEV, repeat the journey with the [signed-in DEV sweep](../../DELIVERY.md#signed-in-dev-sweep) under the [live verification policy](../../DELIVERY.md#test-policy).

## Run a journey

Run `npm run verify:app -- --app <app>` from the repository root on an authorized Linux runner with the locked workspace and Chromium installed. Each invocation replaces `test-results/verification/<app>.json` with one Playwright JSON report. The command returns Playwright's exit status and fails if Playwright exits successfully without a valid report. Keep signed-in reports with the restricted test evidence. [Testing guide](TESTING_GUIDE.md#hosted-suite-coverage) · [Browser job](../../.github/workflows/main.yml) · [Playwright JSON reporter](https://playwright.dev/docs/test-reporters#json-reporter)

Use `--out <path>` to choose the report file. Relative paths start at the repository root. Put launcher options before any Playwright arguments. For example, `npm run verify:app -- --app landing --out test-results/signup.json --grep 'organization signup'` runs the matching signup tests. Add `--dry-run` to see the selected config without starting Playwright. The launcher keeps raw browser output out of the job log.

### Console V2

The [seed configuration](../../scripts/ci-hosted/playwright.console-seed.config.cjs) starts Vite and a loopback egress guard, runs the seed journeys, and writes a report. Use the [live readiness procedure](TESTING_GUIDE.md#console-v2-readiness) for changes that depend on the real backend.

```bash
npm run verify:app -- --app console-v2
```

For a synthetic COD shipment created without a currency, check the stored currency against the global `tenant_currency` setting. When that setting is absent in the test database, verify the currency is null. An explicitly supplied currency should be stored as provided.

### Console and Portal

Run in the GitHub-hosted UI job of the full suite, after installing the dependencies and browser. The preview sweep launches both Next.js apps with a synthetic auth and data fixture and an egress guard. Each command runs the named app's signed-in journeys on desktop and phone in light and dark, then removes its temporary sweep files. English is the default. Set `SWEEP_LOCALE=ar` to verify Arabic. Use the hosted signed-in journey step for screenshot evidence. [Full suite](../../DELIVERY.md#checks) · [Hosted UI job](../../.github/workflows/main.yml) · [Preview sweep configuration](../../scripts/ci-hosted/preview-sweep.config.cjs)

```bash
npm run verify:app -- --app console
npm run verify:app -- --app portal
```

### Landing

The hosted Landing configuration starts the static server with synthetic intake endpoints and a loopback egress guard. [Landing configuration](../../scripts/ci-hosted/playwright.landing.config.cjs)

```bash
npm run verify:app -- --app landing
```

### FieldOps

Use the `fieldops` leg of the [signed-in browser workflow](../../.github/workflows/main.yml)
to start the disposable loopback backend, seed the generated driver accounts and
export the web app. Run the command below in the journey step after setup.
The [FieldOps configuration](../../playwright.fieldops.config.ts) serves the
export. The spec signs in as drivers A and B and uses a separate generated
driver for failed delivery. Keep the job's backend cleanup step.

```bash
npm run verify:app -- --app fieldops
```

The DEV FieldOps web entry is `/fieldops/` on the configured Console V2 DEV origin. Existing installs need to open the new URL, sign in and reinstall the PWA if used. The [DEV deploy readout](../../scripts/deploy/console-v2-dev.mjs) checks both entry routes, exact asset bytes, MIME and headers, missing-asset status, service-worker scope and offline reload before admitting the version.

The [signed-in DEV qualification and legacy retirement follow-up](https://github.com/MasarX/masarx-platform/issues/1781) tracks the isolated synthetic tenant, two generated drivers, verified teardown and the signed-in deploy readout. Keep the legacy route until the signed-in journey passes on the new DEV host.

Manual checks for live route ETAs, COD closeout and currency, end-of-route cash, supervisor approvals and cleared dead outbox entries are in the [FieldOps manual checks](TESTING_GUIDE.md#fieldops-manual-checks).

## Core journeys

The [sweep roles](../../config/dev/sweep-roles.json) define the finance viewer, dispatcher and sender scopes used in the signed-in web checks.

| App and role | Journey and coverage |
| --- | --- |
| Console V2 · operator | Open the KPI dashboard, assign a driver, and reschedule a shipment with seed data. The same spec covers shipment creation in its separate `@live-readiness` run. [Console V2 stories](../../apps/console-v2/tests/e2e/console.e2e.spec.ts) |
| Console · finance viewer | Sign in and see the finance settlements module on the dashboard. [Signed-in dashboard](../../tests/e2e/console-signed-in-coverage.spec.ts) |
| Console · dispatcher | Open dispatch and review pickup wave and request ledgers. [Dispatch and pickups](../../tests/e2e/console-pickup-batch2.spec.ts) |
| Portal · sender | Sign in and see the assigned shipment or the empty state in the correct sender scope. [Signed-in shipments](../../tests/e2e/portal-signed-in-coverage.spec.ts) |
| Portal · sender | In the separate disposable-backend job, track an owned shipment in Arabic and verify an out-of-scope reference returns no results. Then check which changes the sender may ask for. [Sender tracking](../../tests/e2e/portal-tracking-flow.spec.ts) |
| Portal · sender and operator | In the disposable-backend job, a sender asks to cancel two shipments, an operator approves one and declines one, and the sender reads both decisions in English and Arabic. [Sender cancel request](../../tests/e2e/portal-shipment-amend-cancel.spec.ts) |
| Portal · tenant reviewer | Inspect shipment-change diffs and resolve the request. This separate spec needs provisioned demo accounts and a synthetic backend. [Shipment change requests](../../tests/e2e/portal-customer-shipment-changes.spec.ts) |
| Landing · prospective customer | Submit an organization signup, reload pending status and verify the approved Portal links in English and Arabic. Public checks at `LANDING_TENANT_SIGNUP_ENDPOINT` stay pending. Refresh uses a verified Portal session and a matching 48-hour receipt. Any `LANDING_TENANT_SIGNUP_STATUS_ENDPOINT` override must match intake. Configure same-site HTTPS origins with `LANDING_PORTAL_URL` on Landing and `NEXT_PUBLIC_LANDING_ORIGIN` on Portal (or runtime `LANDING_SITE_URL`). [Disposable signup journey](../../tests/journey-e2e/tenant-signup.spec.ts). [Signup intake](../../tests/landing-e2e/landing-tenant-signup.spec.ts) |
| Landing · shipment recipient | Request branch pickup from a verified tracking session in English and Arabic. [Tracking delivery options](../../tests/landing-e2e/landing-tracking-delivery-options.spec.ts) checks the journey. [Policy tests](../../supabase/tests/pgtap/0zz_public_tracking_delivery_options_v1.sql) check the seeded change window in `public_tracking_policy.actions.delivery_option.allowed_statuses`. A missing or empty list closes changes. |
| FieldOps · driver | Sign in, see only the assigned stop, verify policy resolution, and scan a parcel with persistence after reload. [Driver journey](../../tests/fieldops-e2e/fieldops-driver-smoke.spec.ts) |
| FieldOps · driver and warehouse roles | Exercise pre-shift and warehouse screens with gallery fixtures using the default FieldOps configuration. [Onboarding and role flows](../../tests/fieldops-e2e/mobile-v2-driver-onboarding-chain.spec.ts) |
| FieldOps · driver and supervisor | Manual: live route ETAs, COD closeout and currency, end-of-route cash and supervisor approvals in English and Arabic, and cleared dead outbox entries. [FieldOps manual checks](TESTING_GUIDE.md#fieldops-manual-checks) |

Console and Portal manual shipment creation still have `test.skip` stubs pending a provisioning adapter. [Console #693](https://github.com/MasarX/masarx-platform/issues/693) · [Portal #699](https://github.com/MasarX/masarx-platform/issues/699)

The hosted FieldOps browser fixture runs with device attestation off. Use the attestation fixture instructions for native verification. [Disposable backend setup](TESTING_GUIDE.md#disposable-backend-for-signed-in-journeys)
