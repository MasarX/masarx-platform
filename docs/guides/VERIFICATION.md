# Verify the running apps

MasarX QA keeps this guide and the journey map current. A UI change is done when its effect has been observed in the running app. Choose a journey that exercises the affected role and behavior. Check the resulting state, such as a scoped shipment list or a scan that persists after reload, and link the tested commit and run evidence on the issue.

Once the change is on DEV, repeat the journey with the [signed-in DEV sweep](../../DELIVERY.md#signed-in-dev-sweep) under the [live verification policy](../../DELIVERY.md#test-policy).

## Run a journey

Run `npm run verify:app -- --app <app>` from the repository root on an authorized Linux runner with the locked workspace and Chromium installed. Each invocation replaces `test-results/verification/<app>.json` with one Playwright JSON report. The command returns Playwright's exit status and fails if Playwright exits successfully without a valid report. Keep signed-in reports with the restricted test evidence. [Testing guide](TESTING_GUIDE.md#hosted-suite-coverage) · [Browser job](../../.github/workflows/public-ci.yml) · [Playwright JSON reporter](https://playwright.dev/docs/test-reporters#json-reporter)

Use `--out <path>` to choose the report file. Relative paths start at the repository root. Put launcher options before any Playwright arguments. For example, `npm run verify:app -- --app landing --out test-results/signup.json --grep 'organization signup'` runs the matching signup tests. Add `--dry-run` to see the selected config without starting Playwright. The launcher keeps raw browser output out of the job log.

### Console V2

The [seed configuration](../../scripts/ci-hosted/playwright.console-seed.config.cjs) starts Vite and a loopback egress guard, runs the seed journeys, and writes a report. Use the [live readiness procedure](TESTING_GUIDE.md#console-v2-readiness) for changes that depend on the real backend.

```bash
npm run verify:app -- --app console-v2
```

For a synthetic COD shipment created without a currency, check the stored currency against the global `tenant_currency` setting. When that setting is absent in the test database, verify the currency is null. An explicitly supplied currency should be stored as provided.

### Console and Portal

Run in the GitHub-hosted UI job of the full suite, after installing the dependencies and browser. The preview sweep launches both Next.js apps with a synthetic auth and data fixture and an egress guard. Each command runs the named app's signed-in journeys on desktop and phone in light and dark, then removes its temporary sweep files. English is the default. Set `SWEEP_LOCALE=ar` to verify Arabic. Use the hosted signed-in journey step for screenshot evidence. [Full suite](../../DELIVERY.md#checks) · [Hosted UI job](../../.github/workflows/public-ci.yml) · [Preview sweep configuration](../../scripts/ci-hosted/preview-sweep.config.cjs)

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

Use the [FieldOps driver journey job](../../.github/workflows/signed-in-browser.yml)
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

For live route ETAs, use a synthetic route whose last open stop is just after midnight in the organization's time zone while its UTC instant is on the previous day. Open Route and Today in English and Arabic. The last stop's ETA on Route and the finish ETA on Today should show the same local time in the app language. On Route, sort by SLA and verify the after-midnight stop follows stops on the previous day. Group by Time window and check that it falls in Morning. Check that a missing or malformed ETA displays a dash and that an invalid display zone shows the localized unavailable label.

For FieldOps COD closeout, open proof of delivery for a synthetic stop with no shipment, payment-policy or global currency. In English and Arabic, verify the COD step shows the amount without a currency and asks the driver to contact dispatch before collecting cash. In the disposable database, complete the synthetic stop and verify that the saved action and route totals preserve the unrecorded currency. Reopen the stop and verify the readback asks the driver to contact dispatch to resolve the missing currency. Repeat with a configured global currency and check that the wizard, saved action, stop readback and route totals use that currency.

For the same stop, check that Route, Today, Map and Tasks use the proof step’s resolved currency, including when a payment policy overrides the shipment currency. With no currency, check the dispatch guidance on Route, Today and Map and that Today and the COD ledger exclude that amount from their totals. Repeat in Arabic and confirm that cash amounts use Arabic-Indic digits.

For end-of-route cash, sign a cash drop for a synthetic single-currency route and verify the hand-back checklist reads the counted amount from the signed handover. For a synthetic route with collections in two currencies, open the checklist in English and Arabic and verify both amounts have their own currency code. Complete the checklist and reopen the saved reconciliation. Each currency should have its own declared amount, counted amount and variance. For a historical handover without a currency on a mixed route, verify the stored count remains visible separately. For a synthetic collection with no currency on either the action or the shipment, compare `route_cash_totals` from the cash-drop resolver and the end-of-route reconciliation. Both should return the same collected amounts, including a separate entry with a null currency. Repeat with a currency in a different action payload branch that has no collected amount. The collection should still have a null currency. In English and Arabic, open the COD ledger and cash drop when the route has only this collection. Verify both headers show that the currency is unrecorded. The cash drop shows the collected amount without a currency, and both screens direct the driver to dispatch and block handover. Capture an envelope photo before entering a count and verify it registers with the route and collection stops and with no currency. Verify the stop's cash proof remains linked to the collection. Record the currency in dispatch, refresh the route, and verify the driver can sign the handover. Verify the end-of-route checklist also directs the driver to dispatch and the cash-drop signer refuses to record a handover until the collection has a currency.

For supervisor approvals, use a synthetic tenant account with the active supervisor role, route read access and the tenant permission `fieldops_approvals.decide`. Confirm that a supervisor with route read access alone can read Approvals and has no decision controls. On a pending route change or incident, request clarification with a reason, reload and check that the item remains open with **Clarification requested**. Request clarification a second time and reload to verify the item is still open and both requests were recorded. When the answer arrives, use **Record received answer** and reload to check **Clarification received**. Approve one clarified item and reject another, checking after reload that each has left Approvals and any associated route review task has cleared. Check the labels and feedback in English and Arabic. Verify each receipt against its audit row for the reason or answer, authenticated recorder and server timestamp. Hosted coverage is tracked in [#1704](https://github.com/MasarX/masarx-platform/issues/1704).

Reload the supervisor queue in English and Arabic with a pending route and an incident. Check that the route status, planned date, built-in incident type and severity follow the selected language. Planned dates follow the display locale’s digit policy. Check Arabic-Indic digits for `ar-SA` and Latin digits when the screen receives `ar-AE`. If the date cannot be formatted, the route status still appears. The incident statement reads exactly as entered.

## Core journeys

The [sweep roles](../../config/dev/sweep-roles.json) define the finance viewer, dispatcher and sender scopes used in the signed-in web checks.

| App and role | Journey and coverage |
| --- | --- |
| Console V2 · operator | Open the KPI dashboard, assign a driver, and reschedule a shipment with seed data. The same spec covers shipment creation in its separate `@live-readiness` run. [Console V2 stories](../../apps/console-v2/tests/e2e/console.e2e.spec.ts) |
| Console · finance viewer | Sign in and see the finance settlements module on the dashboard. [Signed-in dashboard](../../tests/e2e/console-signed-in-coverage.spec.ts) |
| Console · dispatcher | Open dispatch and review pickup wave and request ledgers. [Dispatch and pickups](../../tests/e2e/console-pickup-batch2.spec.ts) |
| Portal · sender | Sign in and see the assigned shipment or the empty state in the correct sender scope. [Signed-in shipments](../../tests/e2e/portal-signed-in-coverage.spec.ts) |
| Portal · sender | In the separate disposable-backend job, track an owned shipment in Arabic and verify an out-of-scope reference returns no results. [Sender tracking](../../tests/e2e/portal-tracking-flow.spec.ts) |
| Portal · tenant reviewer | Inspect shipment-change diffs and resolve the request. This separate spec needs provisioned demo accounts and a synthetic backend. [Shipment change requests](../../tests/e2e/portal-customer-shipment-changes.spec.ts) |
| Landing · prospective customer | Submit an organization signup and verify the request reference in English and Arabic. [Signup intake](../../tests/landing-e2e/landing-tenant-signup.spec.ts) |
| Landing · shipment recipient | Request branch pickup from a verified tracking session in English and Arabic. [Tracking delivery options](../../tests/landing-e2e/landing-tracking-delivery-options.spec.ts) |
| FieldOps · driver | Sign in, see only the assigned stop, verify policy resolution, and scan a parcel with persistence after reload. [Driver journey](../../tests/fieldops-e2e/fieldops-driver-smoke.spec.ts) |
| FieldOps · driver and warehouse roles | Exercise pre-shift and warehouse screens with gallery fixtures using the default FieldOps configuration. [Onboarding and role flows](../../tests/fieldops-e2e/mobile-v2-driver-onboarding-chain.spec.ts) |

Console and Portal manual shipment creation still have `test.skip` stubs pending a provisioning adapter. [Console #693](https://github.com/MasarX/masarx-platform/issues/693) · [Portal #699](https://github.com/MasarX/masarx-platform/issues/699)

The hosted FieldOps browser fixture runs with device attestation off. Use the attestation fixture instructions for native verification. [Disposable backend setup](TESTING_GUIDE.md#disposable-backend-for-signed-in-journeys)
