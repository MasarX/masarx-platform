# MasarX: rules for agents

Where this file and the code or configuration disagree, the code wins; fix this file in the same PR.

## Project facts

- Repository: https://github.com/MasarX/masarx-platform · main branch: main
- Board (private): https://github.com/orgs/MasarX/projects/9 · Project brief: the board README
- Environments: `ci` and `dev` are active. The owner gave the go for staging on 30 Nov. See [delivery environments](DELIVERY.md#environments) for `stg` and `prod`.
- Release plan: [repository milestones](https://github.com/MasarX/masarx-platform/milestones).
- Cut releases from `main`. Use a release branch only for an urgent fix to a released version. After a cut, accept only safety, privacy or data-loss fixes into that release.
- Leads (thread titles): "MasarX Master", "MasarX Delivery", "MasarX QA", "MasarX Design"
- UI project: yes
- Other repos: none
- Links: [DELIVERY.md](DELIVERY.md), [DESIGN.md](DESIGN.md), the portfolio engineering standard and orchestration skill.

## Product, vision and current goal

MasarX is a last-mile delivery platform. Delivery operators, third-party logistics providers and last-mile platforms connect their client systems to it, then run shipments, warehouse activity, field execution and customer communication in one place.

**Vision (one to three years).** Any last-mile delivery business runs its whole operation on MasarX. Each milestone names the step it advances:

1. **Connect:** any client system sends deliveries through configuration, with no code.
2. **Run:** operators, warehouses, drivers and customers work from one shared shipment record in Arabic and English, and every decision can be traced.
3. **Scale:** many organisations share one platform. Each has its own clients and fleet, and all can use a vetted marketplace driver network.

**Built for the long run.** Every feature follows these constraints.

- **Works for many organisations.** Tenant data stays isolated, and each role gets only the access it needs. A difference between tenants or clients is configuration, never code.
- **Shared configuration.** All apps use versioned mappings, workflows, policies, SLAs and templates. Record the definition that wins scope resolution with each decision.
- **One shipment record.** The console, portal, FieldOps and public tracking use the same server-side contracts for reads and writes.
- **State, reason and next action.** Operators see the current state, the decision that produced it and the actions their role allows. Integration staff see the mapping, the workflow run and its retries. Customers see only their own shipment's status and delivery options.
- **Arabic and English everywhere.** Every screen, message and document supports both, including right-to-left layouts.

**Current goal.** Prove the core jobs end to end on DEV and staging, and ship v0.2.0 (first staging release, due 2 Dec) and v0.3.0 (production readiness proven on staging, due 4 Dec):

- operators create and dispatch shipments;
- drivers run an attested shift in FieldOps;
- customers track shipments and request changes.

## Single sources

- Schema, functions, grants and row-level security: the ordered history in `supabase/migrations/`.
- Edge Function deployment inventory: `config/edge/functions.json`.
- Test impact: `config/ci/test-impact-map.json`; critical paths: [Critical changes](#critical-changes-the-only-changes-that-get-a-review).

## Commands

On the shared workstation, push and let hosted CI run tests, lint, typecheck and builds.

- Set up: `npm ci --ignore-scripts` with the Node version in `.nvmrc`; lint, format, typecheck, build and run: [LOCAL_SETUP.md](docs/guides/LOCAL_SETUP.md#command-reference).
- One test file: `npm run test:unit -- --runTestsByPath <file>` or `npm run test:e2e -- --project=<app> <spec>` ([details](docs/guides/TESTING_GUIDE.md#run-one-test-file)).
- Affected and full suites: `npm run ci:local:impact -- --base-ref origin/main` and `npm run ci:local:strict`; [pgTAP](docs/guides/TESTING_GUIDE.md#2-pgtap-schema--rls-verification); running app: [VERIFICATION.md](docs/guides/VERIFICATION.md).

## Must-follow coding rules

1. Never copy one environment's data into another, so real records stay protected. Use an isolated test database and generated data. No automated check yet: the critical-change review checks database-target selection.
2. Check access on the server to protect each tenant's records; the client is never the boundary. Deny by default and test each role. `Database pgTAP` checks database grants and row access.
3. Keep each release's schema usable by the previous release's code, so rollback works. Add schema first; ship drops, renames and narrowing only after an earlier release stops using the old shape. `Database pgTAP` checks replayed contracts; see the [migration rules](docs/product/standards/backend/migrations.md#masarx-migration-rules).
4. Get a [verdict on critical changes](#critical-changes-the-only-changes-that-get-a-review) to catch risks to data and release controls. `ci-gate` checks the verdict. Use the standard queue checks for other changes.
5. Keep credentials and private information in approved storage to prevent exposure. Use synthetic examples and [screen public contributions](DELIVERY.md#public-contribution-screening). `Append-only migrations` checks commit identities and added content.

Before adding anything, search the repo, accessible portfolio sources and the board; prefer removal, existing code, built-ins and installed tools. Add an extension point only for a second real consumer. File duplication as a bug and consolidate it in its own PR. Summarize the search and cite current primary documentation for additions, without exposing private sources.

Read affected code and callers first. Give each PR one purpose; update docs with behavior changes. Cite verified evidence and preserve the original when correcting a claim. File a dated bug for temporary workarounds. See [PRs](DELIVERY.md#branching-and-merging), [tests](DELIVERY.md#test-policy) and [CI](DELIVERY.md#checks).

Keep each rule or value in one source. See [configuration, contracts and runtime](docs/product/standards/global/conventions.md#configuration-contracts-and-runtime) and [UI design rules](DESIGN.md#9-rules).

The owner's approval is required only for production deploys, moving a release date later, spending money or using paid services, access only the owner can grant, destructive operations on real data, making private things public, and closing the project.

## Critical changes (the only changes that get a review)

A critical change gets one independent review of its exact head, with every finding reported together. Any other change gets no review. The thread that made it merges it when required CI passes.

[Critical paths](config/ci/critical-paths.json) drives the CI verdict check. Apply these categories to behavior outside the listed paths too.

- Production configuration and deploys.
- Storage, reading, scoping and rotation of secrets, including token helpers.
- Real data, including every migration, deletion, purges, retention, audit logs, history, backups, restores and database-target selection. This includes sign-in, permissions, server-side access decisions, SQL grants, row-level security, security-definer functions, API contract views and personal data in exports, prints and outbound messages.
- Safety-critical rules until end-to-end tests cover every project safety rule. Each new safety rule requires review until its end-to-end test lands. [Issue #558](https://github.com/MasarX/masarx-platform/issues/558) tracks the rule and test inventory.
- Public repository, package or bucket visibility and new public endpoints.
- Hosts, servers, DNS and firewalls, including public ingress routes, CORS, token rules, rewrites, egress proxies and allowlists.
- Repository settings, rulesets and release gates, including privacy screening, CI configuration, quarantine and accepted-failure lists, and scripts run by CI or deploy workflows directly or through `package.json` script entries. Deleting, skipping or weakening a test, including pgTAP authorization and contract tests, or changing the test-file guard allowlist is critical.

Documentation changes that alter a manual or automated merge or deploy gate, or who must review or approve a change, are critical.

**Not critical on their own.** Dependencies and lockfiles, internal tools under `/tooling/` outside the public ingress worker, money rules, and added or changed tests that preserve existing checks.

## Data safety

See the [personal data inventory and retention rules](docs/guides/DATA_SAFETY.md), the [production backup requirement](DELIVERY.md#deploys) and the [migration rules](docs/product/standards/backend/migrations.md#masarx-migration-rules).

## Privacy

- Keep chats, logs and source repositories free of secrets. Research with authorized read-only access and leave discovered credentials unused.
- Generate credential-shaped fixtures at runtime from synthetic values; never commit literal credential-shaped fixtures. Keep environment files and real credentials out of version control.
- See [public contribution screening](DELIVERY.md#public-contribution-screening) for public material, branch and commit identity, and [exposure response](DELIVERY.md#security) for pushed material.
