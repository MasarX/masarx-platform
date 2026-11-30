# MasarX: rules for agents

## Project facts

- Repository: https://github.com/MasarX/masarx-platform · main branch: main
- Board (private): https://github.com/orgs/MasarX/projects/9 · Project brief: the board README
- Environments: `ci` and `dev` are active. See [delivery environments](DELIVERY.md#environments) for `stg`, `prod` and the deploy target.
- Release plan: [repository milestones](https://github.com/MasarX/masarx-platform/milestones).
- Leads (thread titles): "MasarX Master", "MasarX Delivery", "MasarX QA", "MasarX Design"
- UI project: yes
- Other repos: none
- Links: [DELIVERY.md](DELIVERY.md), [DESIGN.md](DESIGN.md), the portfolio engineering standard and the portfolio orchestration skill.

## Product, vision and current goal

MasarX is a last-mile delivery platform. Delivery operators, third-party logistics providers and last-mile platforms connect their client systems to it, then run shipments, warehouse activity, field execution and customer communication in one place. Operators and integration staff work in the console, drivers and field teams in the FieldOps app, tenant users in the portal, and recipients use public tracking.

**Vision (one to three years).** Any last-mile delivery business runs its whole operation on MasarX. Each [milestone](https://github.com/MasarX/masarx-platform/milestones) names the step it advances:

1. **Connect:** any client system sends deliveries through configuration, with no code.
2. **Run:** operators, warehouses, drivers and customers work from one shared shipment record in Arabic and English, and every decision can be traced.
3. **Scale:** many organisations share one platform. Each has its own clients and fleet, and all can use a vetted marketplace driver network.

**Built for the long run.** Every feature follows these constraints, so parallel work fits the vision:

- **Works for many organisations.** Tenant data stays isolated, and each role gets only the access it needs. A difference between tenants or clients is configuration, never code.
- **Configured, not coded.** Mappings, workflows, policies, SLAs and templates are versioned records shared by every app. Policy resolves from the applicable scopes, and the winning definition is recorded with each operational decision.
- **One shipment record.** The console, portal, FieldOps and public tracking read and change the same server-side contracts. No app keeps its own copy of the truth.
- **State, reason and next action.** Operators see the current state, the decision that produced it and the actions their role allows. Integration staff see the mapping, the workflow run and its retries. Customers see only their own shipment's status and delivery options.
- **Arabic and English everywhere.** Every screen, message and document supports both, including right-to-left layouts.

**Current goal.** Prove the core jobs end to end on DEV, then ship the first staging release ([v0.2.0](https://github.com/MasarX/masarx-platform/milestone/1)) once the owner is satisfied with DEV:

- operators create and dispatch shipments;
- drivers run an attested shift in FieldOps;
- customers track shipments and request changes.

## Architecture and single sources

- See [app entry points](docs/guides/LOCAL_SETUP.md#application-entry-points). [SQL migrations](supabase/migrations) are the ordered schema, function, grant and RLS history. The [deployment inventory](config/edge/functions.json) lists [Edge Functions](supabase/functions).
- Setup, CI, test and deploy tooling live in `scripts/`. See [CI checks](DELIVERY.md#checks) and [test sources](docs/guides/TESTING_GUIDE.md#hosted-suite-coverage).

## Commands

Push and let CI run tests, lint, typecheck and builds. Do not run them locally on the shared workstation.

- [Setup and local app commands](docs/guides/LOCAL_SETUP.md)
- [Lint, format, typecheck and build commands](docs/guides/LOCAL_SETUP.md#command-reference)
- [Affected and full verification commands](docs/guides/TESTING_GUIDE.md#hosted-suite-coverage) and [pgTAP requirements](docs/guides/TESTING_GUIDE.md#2-pgtap-schema--rls-verification)

## Must-follow coding rules

- Open one issue per root cause before fixing a finding. Follow [PR and bulk issue closure rules](DELIVERY.md#branching-and-merging).
- Search the repository, accessible portfolio sources and the board before adding anything. Prefer removal or reuse of existing code, built-ins or installed tools. Add extension points only for a second real consumer. File duplicate implementations as bugs and consolidate them in their own PR. For additions, summarize the search and cite current primary docs without exposing private sources.
- Read affected code and callers before editing and reproduce defects before fixing them. Give each PR one reviewable purpose and update docs with behavior changes. Cite verified evidence and preserve the original when correcting a claim. File a dated bug for any temporary workaround.
- Follow the [configuration, contract and runtime rules](docs/product/standards/global/conventions.md#configuration-contracts-and-runtime).
- Follow the [test policy](DELIVERY.md#test-policy) and [CI checks and runner rules](DELIVERY.md#checks).
- Apply the [critical-change review rule](#critical-changes-the-only-changes-that-get-a-review) when preparing a PR.
- Follow the [design rules](DESIGN.md#9-rules) for UI changes.
- The owner's approval is required only for production deployments, spending money or using paid services, access only the owner can grant, destructive operations on real data, and making private things public.

## Critical changes (the only changes that get a review)

[Critical paths](config/ci/critical-paths.json) lists the file rules used by the CI verdict check. Use the categories below to assess the behavior of a change, including changes CI cannot classify by path.

- Production configuration and deploys.
- Storage, reading, scoping and rotation of secrets, including token helpers.
- Real data, including every migration, deletion, purges, retention, audit logs, history, backups, restores and database-target selection. This includes sign-in, permissions, server-side access decisions, SQL grants, row-level security, security-definer functions, API contract views and personal data in exports, prints and outbound messages.
- Safety-critical rules until end-to-end tests cover every project safety rule. Each new safety rule requires review until its end-to-end test lands. [Issue #558](https://github.com/MasarX/masarx-platform/issues/558) tracks the rule and test inventory.
- Public repository, package or bucket visibility and new public endpoints.
- Hosts, servers, DNS and firewalls, including public ingress routes, CORS, token rules, rewrites, egress proxies and allowlists.
- Repository settings, rulesets and release gates, including privacy screening, CI configuration, quarantine and accepted-failure lists, and scripts run by CI or deploy workflows directly or through `package.json` script entries. Deleting, skipping or weakening a test, including pgTAP authorization and contract tests, or changing the test-file guard allowlist is critical.

Documentation changes that alter a manual or automated merge or deploy gate, or who must review or approve a change, are critical.

**Not critical on their own.** Dependencies and lockfiles, internal tools under `/tooling/` outside the public ingress worker, money rules, and added or changed tests that preserve existing checks. Spending money still requires the owner's approval.

Follow the [review and merge process](DELIVERY.md#branching-and-merging).

## Data safety

Use an isolated test database and generated data. Never copy data between environments. Follow the [data handling, inventory and retention rules](docs/guides/DATA_SAFETY.md), [migration rules](docs/product/standards/backend/migrations.md#masarx-migration-rules) and [production backup requirement](DELIVERY.md#deploys).

## Privacy

- Keep secrets out of chats, logs and source repositories. Research with authorized read-only access and leave discovered credentials unused.
- Generate credential-shaped fixtures at runtime from synthetic values. Never commit literal credential-shaped fixtures. Keep environment files and real credentials out of version control.
- Follow [public contribution screening](DELIVERY.md#public-contribution-screening) for what may be public, branch and commit identity, and screening before pushing or publishing. Follow the [exposure response](DELIVERY.md#security) for pushed material.
