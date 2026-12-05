# Verify the running apps

MasarX QA keeps this guide and the journey map current. A UI change is done when its effect has been observed in the running app. Choose a journey that exercises the affected role and behavior. Check the resulting state, such as a scoped shipment list or a scan that persists after reload, and link the tested commit and run evidence on the issue.

Once the change is on DEV, repeat the journey with the [signed-in DEV sweep](../../DELIVERY.md#signed-in-dev-sweep) under the [live verification policy](../../DELIVERY.md#test-policy).

## Run a journey

Run these Bash commands from the repository root on an authorized Linux runner, with the locked workspace and Chromium installed as described in the [testing guide](TESTING_GUIDE.md#hosted-suite-coverage) and [browser job](../../.github/workflows/public-ci.yml). Keep JSON reports from signed-in runs with the restricted test evidence. `PLAYWRIGHT_JSON_OUTPUT_FILE` sets the destination for the [Playwright JSON reporter](https://playwright.dev/docs/test-reporters#json-reporter).

### Console V2

The [seed configuration](../../scripts/ci-hosted/playwright.console-seed.config.cjs) starts Vite and a loopback egress guard, runs the seed journeys, and writes a report. Use the [live readiness procedure](TESTING_GUIDE.md#console-v2-readiness) for changes that depend on the real backend.

```bash
PLAYWRIGHT_JSON_OUTPUT_FILE="$PWD/test-results/console-v2.json" \
  npm run test:e2e -- --config scripts/ci-hosted/playwright.console-seed.config.cjs --reporter=json
```

For a synthetic COD shipment created without a currency, check the stored currency against the global `tenant_currency` setting. When that setting is absent in the test database, verify the currency is null. An explicitly supplied currency should be stored as provided.

### Console and Portal

Run in the GitHub-hosted UI job of the [full suite](../../DELIVERY.md#checks), with the dependencies and browser from the [signed-in journey step](../../.github/workflows/public-ci.yml). The [preview sweep configuration](../../scripts/ci-hosted/preview-sweep.config.cjs) launches both Next.js apps, a synthetic auth and data fixture, and an egress guard. It runs signed-in journeys on desktop and phone in light and dark. Set `SWEEP_LOCALE=ar` when verifying Arabic.

```bash
SWEEP_LOCALE=en SWEEP_CONSOLE_JOURNEYS=1 \
  PLAYWRIGHT_JSON_OUTPUT_FILE="$RUNNER_TEMP/console-portal.json" \
  npm run test:e2e -- --config scripts/ci-hosted/preview-sweep.config.cjs --reporter=json
```

### FieldOps

Use the [FieldOps driver journey job](../../.github/workflows/signed-in-browser.yml)
to start the disposable loopback backend, seed the generated driver accounts and
export the web app. Run the command below in the journey step after setup.
The [FieldOps configuration](../../playwright.fieldops.config.ts) serves the
export. The spec signs in as drivers A and B and uses a separate generated
driver for failed delivery. Keep the job's backend cleanup step.

```bash
FIELDOPS_HOSTED_JOURNEY=1 PLAYWRIGHT_JSON_OUTPUT_FILE="$RUNNER_TEMP/fieldops.json" \
  npm run test:e2e:fieldops -- --reporter=json
```

The DEV FieldOps web entry is `/fieldops/` on the configured Console V2 DEV origin. Existing installs need to open the new URL, sign in and reinstall the PWA if used. The [DEV deploy readout](../../scripts/deploy/console-v2-dev.mjs) checks both entry routes, exact asset bytes, MIME and headers, missing-asset status, service-worker scope and offline reload before admitting the version.

The [signed-in DEV qualification and legacy retirement follow-up](https://github.com/MasarX/masarx-platform/issues/1781) tracks the isolated synthetic tenant, two generated drivers, verified teardown and the signed-in deploy readout. Keep the legacy route until the signed-in journey passes on the new DEV host.

For live route ETAs, use a synthetic route whose last open stop is just after midnight in the organization's time zone while its UTC instant is on the previous day. Open Route and Today in English and Arabic. The last stop's ETA on Route and the finish ETA on Today should show the same local time in the app language. On Route, sort by SLA and verify the after-midnight stop follows stops on the previous day. Group by Time window and check that it falls in Morning. Check that a missing or malformed ETA displays a dash and that an invalid display zone shows the localized unavailable label.

For FieldOps COD closeout, open proof of delivery for a synthetic stop with no shipment, payment-policy or global currency. In English and Arabic, verify the COD step shows the amount without a currency and asks the driver to contact dispatch before collecting cash. In the disposable database, complete the synthetic stop and verify that the saved action and route totals preserve the unrecorded currency. Reopen the stop and verify the readback asks the driver to contact dispatch to resolve the missing currency. Repeat with a configured global currency and check that the wizard, saved action, stop readback and route totals use that currency.

For the same stop, check that Route, Today, Map and Tasks use the proof step’s resolved currency, including when a payment policy overrides the shipment currency. With no currency, check the dispatch guidance on Route, Today and Map and that Today and the COD ledger exclude that amount from their totals. Repeat in Arabic and confirm that cash amounts use Arabic-Indic digits.

For end-of-route cash, sign a cash drop for a synthetic single-currency route and verify the hand-back checklist reads the counted amount from the signed handover. For a synthetic route with collections in two currencies, open the checklist in English and Arabic and verify both amounts have their own currency code. Complete the checklist and reopen the saved reconciliation. Each currency should have its own declared amount, counted amount and variance. For a historical handover without a currency on a mixed route, verify the stored count remains visible separately. For a synthetic collection with no currency on either the action or the shipment, compare `route_cash_totals` from the cash-drop resolver and the end-of-route reconciliation. Both should return the same collected amounts, including a separate entry with a null currency. Repeat with a currency in a different action payload branch that has no collected amount. The collection should still have a null currency. In English and Arabic, open the COD ledger and cash drop when the route has only this collection. Verify both headers show that the currency is unrecorded. The cash drop shows the collected amount without a currency, and both screens direct the driver to dispatch and block handover. Capture an envelope photo before entering a count and verify it registers with the route and collection stops and with no currency. Verify the stop's cash proof remains linked to the collection. Record the currency in dispatch, refresh the route, and verify the driver can sign the handover. Verify the end-of-route checklist also directs the driver to dispatch and the cash-drop signer refuses to record a handover until the collection has a currency.

Gap: the runners use separate configurations and fixtures, with no single launcher or combined JSON report; tracked in [#1148](https://github.com/MasarX/masarx-platform/issues/1148).

For supervisor approvals, use a synthetic tenant account with the active supervisor role, route read access and the tenant permission `fieldops_approvals.decide`. Confirm that a supervisor with route read access alone can read Approvals and has no decision controls. On a pending route change or incident, request clarification with a reason, reload and check that the item remains open with **Clarification requested**. Request clarification a second time and reload to verify the item is still open and both requests were recorded. When the answer arrives, use **Record received answer** and reload to check **Clarification received**. Approve one clarified item and reject another, checking after reload that each has left Approvals and any associated route review task has cleared. Check the labels and feedback in English and Arabic. Verify each receipt against its audit row for the reason or answer, authenticated recorder and server timestamp. Hosted coverage is tracked in [#1704](https://github.com/MasarX/masarx-platform/issues/1704).

Reload the supervisor queue in English and Arabic with a pending route and an incident. Check that the route status, planned date, built-in incident type and severity follow the selected language. Arabic dates use Arabic-Indic digits. If the date cannot be formatted, the route status still appears. The incident statement reads exactly as entered.

## Core journeys

The [sweep roles](../../config/dev/sweep-roles.json) define the finance viewer, dispatcher and sender scopes used in the signed-in web checks.

| App and role | Journey and coverage |
| --- | --- |
| Console V2 · operator | Open the KPI dashboard, assign a driver, and reschedule a shipment with seed data. The same spec covers shipment creation in its separate `@live-readiness` run. [Console V2 stories](../../apps/console-v2/tests/e2e/console.e2e.spec.ts) |
| Console · finance viewer | Sign in and see the finance settlements module on the dashboard. [Signed-in dashboard](../../tests/e2e/console-signed-in-coverage.spec.ts) |
| Console · dispatcher | Open dispatch and review pickup wave and request ledgers. [Dispatch and pickups](../../tests/e2e/console-pickup-batch2.spec.ts) |
| Portal · sender | Sign in and see the assigned shipment or the empty state in the correct sender scope. [Signed-in shipments](../../tests/e2e/portal-signed-in-coverage.spec.ts) |
| Portal · tenant reviewer | Inspect shipment-change diffs and resolve the request. This separate spec needs provisioned demo accounts and a synthetic backend. [Shipment change requests](../../tests/e2e/portal-customer-shipment-changes.spec.ts) |
| FieldOps · driver | Sign in, see only the assigned stop, verify policy resolution, and scan a parcel with persistence after reload. [Driver journey](../../tests/fieldops-e2e/fieldops-driver-smoke.spec.ts) |
| FieldOps · driver and warehouse roles | Exercise pre-shift and warehouse screens with gallery fixtures using the default FieldOps configuration. [Onboarding and role flows](../../tests/fieldops-e2e/mobile-v2-driver-onboarding-chain.spec.ts) |

Gap: Console and Portal manual shipment creation and Portal tracking are `test.skip` stubs pending a provisioning adapter; tracked in [#693](https://github.com/MasarX/masarx-platform/issues/693) (Console) and [#699](https://github.com/MasarX/masarx-platform/issues/699) (Portal). The hosted FieldOps browser fixture runs with device attestation off. Use the [attestation fixture instructions](TESTING_GUIDE.md#disposable-backend-for-signed-in-journeys) for native verification.
