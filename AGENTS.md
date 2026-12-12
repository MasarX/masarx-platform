# MasarX: rules for agents

Where this file and the code or configuration disagree, the code wins; fix this file in the same PR.

## Project facts

- Repo: https://github.com/MasarX/masarx-platform (`main`) · Other repos: none · UI project: yes
- Board (private): https://github.com/orgs/MasarX/projects/9 · Brief: board README · [Milestones](https://github.com/MasarX/masarx-platform/milestones)
- Environments: `ci`, `dev` active. Staging (`stg`) and production (`prod`) are configured and paused. ([environments](DELIVERY.md#environments), [staging deploys](DELIVERY.md#staging-deploys))
- Leads: "MasarX Master", "MasarX Delivery", "MasarX QA", "MasarX Design"
- Links: [DELIVERY.md](DELIVERY.md), [DESIGN.md](DESIGN.md), portfolio engineering standard, orchestration skill

## Product, vision and current goal

MasarX is a last-mile delivery platform where operators, 3PLs and platforms connect client systems and run shipments, warehouse activity, field execution and customer communication in one place.

**Vision (1-3 years).** Any last-mile delivery business runs its whole operation on MasarX:

1. **Connect:** client systems send deliveries through configuration, with no code.
2. **Run:** operators, warehouses, drivers and customers share one shipment record in Arabic and English, with every decision traceable.
3. **Scale:** many organisations share one platform, each with its own clients and fleet, plus a vetted marketplace driver network.

**Built for the long run:**

- **Multi-tenant:** tenant data stays isolated; each role gets only the access it needs; tenant or client differences are configuration, never code.
- **Shared configuration:** all apps use versioned mappings, workflows, policies, SLAs and templates; record the winning definition with each decision.
- **One shipment record:** console, portal, FieldOps and public tracking use the same server-side read/write contracts.
- **State, reason and next action:** operators see current state, decision and role-allowed actions; integration staff see mapping, workflow run and retries; customers see only their own shipment's status and delivery options.
- **Arabic and English everywhere:** every screen, message and document supports both, including RTL layouts.

**Current goal.** Prove the core jobs end to end on DEV and staging and ship the active [Milestones](https://github.com/MasarX/masarx-platform/milestones): operators create and dispatch shipments; drivers run an attested shift in FieldOps; customers track shipments and request changes.

## Single sources

- Schema, functions, grants, RLS: ordered history in `supabase/migrations/`.
- Edge Functions inventory: `config/edge/functions.json`.
- [Hosted CI selector](scripts/ci-hosted/changes.cjs), [local CI surfaces](config/ci/deploy-surfaces.json) and [critical paths](config/ci/critical-paths.json).

## Commands

On the shared workstation, push and let hosted CI run tests, lint, typecheck and builds.

- Setup: `npm ci --ignore-scripts` (Node in `.nvmrc`); lint, format, typecheck, build, run: [LOCAL_SETUP.md](docs/guides/LOCAL_SETUP.md#command-reference).
- One test: `npm run test:unit -- --runTestsByPath <file>` or `npm run test:e2e -- --project=<app> <spec>` ([details](docs/guides/TESTING_GUIDE.md#run-one-test-file)).
- Suites: `npm run ci:local:impact -- --base-ref origin/main`, `npm run ci:local:strict`, [pgTAP](docs/guides/TESTING_GUIDE.md#2-pgtap-schema--rls-verification), [VERIFICATION.md](docs/guides/VERIFICATION.md).

## Must-follow coding rules

1. Never copy one environment's data into another; use an isolated test DB and generated data. Critical-change review checks DB-target selection.
2. Enforce access on the server (never trust the client); deny by default and test each role. `Database pgTAP` checks grants and row access.
3. Keep each release's schema usable by the prior release's code for rollback: add first; drop, rename or narrow only after the prior release stops using the old shape. `Database pgTAP` checks replayed contracts ([migration rules](docs/product/standards/backend/migrations.md#masarx-migration-rules)).
4. Get a [verdict on critical changes](#critical-changes-the-only-changes-that-get-a-review) (`ci-gate` checks it); other changes follow [branching and merging rules](DELIVERY.md#branching-and-merging).
5. Keep credentials and private data in approved storage; use synthetic examples and [screen public contributions](DELIVERY.md#public-contribution-screening). `Append-only migrations` checks commit identities and added content.

Before adding anything, search the repo, accessible portfolio sources and board; prefer removal, existing code, built-ins and installed tools. Add an extension point only for a second real consumer. File duplication as a bug and consolidate in its own PR. Summarize the search and cite current primary docs for additions without exposing private sources.

Read affected code and callers first. Keep PRs focused and update docs with behavior changes. Fix root causes, cite verified evidence and preserve the original when correcting a claim. See [PRs](DELIVERY.md#branching-and-merging), [tests](DELIVERY.md#test-policy) and [CI](DELIVERY.md#checks). Keep each rule or value in one source ([conventions](docs/product/standards/global/conventions.md#configuration-contracts-and-runtime), [UI rules](DESIGN.md#9-rules)).

Owner approval is required only for: production deploys, moving a release date later, spending money or paid services, owner-only access, destructive operations on real data, making private things public, and closing the project.

## Critical changes (the only changes that get a review)

[Critical paths](config/ci/critical-paths.json) drives the CI verdict check; apply these categories outside listed paths too:

- Production configuration and deploys.
- Secret storage, reading, scoping and rotation, including token helpers.
- Real data: every migration, deletion, purge, retention, audit log, history, backup, restore and DB-target selection, plus sign-in, permissions, server access decisions, SQL grants, RLS, security-definer functions, API contract views, and personal data in exports, prints and outbound messages.
- Safety-critical rules until e2e tests cover every rule; each new safety rule requires review until its e2e test lands ([Issue #558](https://github.com/MasarX/masarx-platform/issues/558)).
- Public repo, package or bucket visibility and new public endpoints.
- Hosts, servers, DNS and firewalls: public ingress routes, CORS, token rules, rewrites, egress proxies and allowlists.
- Repo settings, rulesets and release gates: privacy screening, CI config, quarantine and accepted-failure lists, scripts run by CI/deploy workflows directly or via `package.json`, deleting/skipping/weakening tests (including pgTAP authorization/contract tests), changing the test-file guard allowlist, or doc changes altering a manual/automated merge or deploy gate or who must review or approve a change.

**Not critical on their own.** Dependencies and lockfiles, internal tools under `/tooling/` outside the public ingress worker, money rules, and added or changed tests preserving existing checks.

## Data safety

See [personal data inventory and retention](docs/guides/DATA_SAFETY.md), [production backups](DELIVERY.md#deploys) and [migration rules](docs/product/standards/backend/migrations.md#masarx-migration-rules).

## Privacy

- Keep chats, logs and repos free of secrets. Research with authorized read-only access; leave discovered credentials unused.
- Generate credential-shaped fixtures at runtime from synthetic values; never commit literal credential-shaped fixtures, env files or real credentials.
- See [public contribution screening](DELIVERY.md#public-contribution-screening) (public material, branch/commit identity) and [exposure response](DELIVERY.md#security) (pushed material).
