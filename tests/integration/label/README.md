# Shipment print benchmark

**Qualification is blocked pending an authorized run and timing evidence.**
Use a dedicated GitHub-hosted Linux job with the same checkout, toolchain,
Docker and image prerequisites as the [hosted backend](../../../scripts/ci-hosted/backend.cjs).
Use a clean output directory and generated data only. The job must have a
performance budget and permission to provision and destroy its own stack.
Do not supply project credentials, connection overrides or setup skip flags.

## Select only this suite

From the repository root in that job, run

```sh
RUN_SHIPMENTS_PRINT_BENCHMARK_TEST=true \
SHIPMENTS_PRINT_BENCHMARK_PROFILE=quick \
node scripts/ci-hosted/backend.cjs shipment-print --runTestsByPath tests/integration/label/shipments-print-cloud-benchmark.test.js
```

The backend allocates loopback ports, starts a fresh disposable Supabase stack,
replays and verifies the migrations, prepares Edge and activates the pristine
integration database. It authorizes that stack's local renderer URL and supplies
the generated credentials. The [runner](../../../scripts/tests/run-integration-cloud.js)
checks the stack binding before Edge readiness, shared code checks and fixture
bootstrap. The suite probes the renderer role and the child signs print requests.
The backend tears down the stack after the run.

Direct Jest, cloud runner and download CLI invocations cannot provision this
setup. The [ordinary hosted shards](../../../scripts/ci-hosted/integration.cjs)
keep the benchmark off. [Nightly coverage](../../../config/ci/nightly-out-of-scope.json)
excludes it. No workflow dispatch is added by this command.

## Evidence for qualification

Record the commit, run link, profile and Jest result on [#577](https://github.com/MasarX/masarx-platform/issues/577).
Require one passing test with zero skips and both scenario summaries in the
`[shipments-print-cloud-benchmark]` log. Retain the same run's `aggregate.json`,
`single-optimize-5.json` and `multi-optimize-5.json` under
`tmp/shipments-print-cloud-benchmark/` as restricted artifacts. Share only
screened timings because the scenario files include environment details.

Check that each aggregate entry's `boxes` matches the scenario file's
`config.boxes_per_shipment` (one for single, five for multi). A missing count or
a mismatch with the requested count stops the suite before it writes the aggregate.
For each scenario, verify five samples each in `first_request` and `second_request`.
Report p50, p95 and hit rate against the 100 ms target for both requests.
The [benchmark](../../../scripts/ops/labels-print-workflow-benchmark.js) measures
time to a signed URL with fresh label generation. A Jest pass alone proves
neither the target hit rate nor the time to transfer the PDF.
