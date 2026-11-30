# MasarX: rules for agents

## Project facts

- Repository: https://github.com/MasarX/masarx-platform · main branch: main
- Board (private): https://github.com/orgs/MasarX/projects/9 · Project brief: the board README
- Environments: `ci` and `dev` are active. `stg` and `prod` exist only as GitHub environments, with no deployed project. DEV is the only target until the owner is satisfied (owner, 26 Nov). See [delivery environments](DELIVERY.md#environments).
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

- `apps/console-v2/` contains the operations console. `apps/console-v2/src/App.tsx` wires the router and app providers.
- `apps/console/` contains the Next.js console. `apps/console/app/layout.tsx` defines its root layout.
- `apps/portal/` contains the tenant portal. `apps/portal/app/layout.tsx` defines its root layout.
- `apps/fieldops/` contains the mobile field app. `apps/fieldops/App.tsx` defines its root.
- `apps/shared/` contains shared web app code. `apps/shared/app-layout.tsx` defines the shared layout.
- `supabase/migrations/` is the ordered SQL history for schema, database functions, grants and row-level security.
- `supabase/functions/` contains Edge Functions. `config/edge/functions.json` defines the function deployment inventory.
- `supabase/tests/pgtap/` contains database contract tests. `scripts/tests/run-pgtap-cloud.js` is the runner behind the root pgTAP script.
- `scripts/` contains tooling for setup, CI, testing and deployment. `scripts/ci-hosted/changes.cjs` defines hosted CI change selection.
- `tests/` contains application tests by suite. `config/ci/test-impact-map.json` defines test impact mapping.

## Commands

Push and let CI run tests, lint, typecheck and builds. Do not run them locally on the shared workstation.

- Set up: use the Node.js version in `.nvmrc` and run `npm ci --ignore-scripts` at the repository root.
- Lint command references: `npm run lint:frontend`, `npm run lint:structure`, `npm run lint:commands`, `npm run lint:docs:ssot`, `npm run lint:db` and `npm run lint:db:managed-grants`.
- Format Console V2: `npm --prefix apps/console-v2 run format`.
- Typecheck command references: `npm run typecheck:frontend`, `npm --prefix apps/console-v2 run typecheck`, or `npm run typecheck:fieldops`.
- Affected tests: after a push to a pull request, the [CI workflow](.github/workflows/public-ci.yml) selects affected jobs and `ci-gate` checks their results. Command reference: `npm run ci:local:impact -- --base-ref origin/main`.
- Full tests: the same workflow runs the full hosted CI graph on `merge_group`, with `ci-gate` aggregating the results. Command reference: `npm run ci:local:strict`. See the [testing guide](docs/guides/TESTING_GUIDE.md) for suite commands and backend requirements.
- pgTAP: the `Database pgTAP` matrix runs all six shards when CI selects database coverage on a pull request and on every `merge_group`. Command reference: `npm run test:pgtap`, which uses `psql` and requires a verified, isolated PostgreSQL test database with the Supabase schema and fixtures.
- Build command references: `npm run build` in the Console, Console V2 or Portal app directory and `npm run build:landing` at the root.
- Run locally: `npm run dev:console:v2`, `npm run dev:console`, `npm run dev:portal`, `npm run dev:fieldops` or `npm run dev:landing`. See `docs/guides/LOCAL_SETUP.md` for backend setup.

## Must-follow coding rules

- Definition of done: open an issue before fixing a finding, one issue per root cause. Every PR names its issue using `Closes #n` or `Refs #n`.
- Bulk-close issues by their content, never by title prefix. Have an independent reviewer spot-check a sample.
- Before adding anything, search the repository and the portfolio sources and board you can access. Prefer removing duplication or reusing existing code, built-ins or installed tools. Add an extension point when it has a second real consumer. Report duplicate implementations as bugs and consolidate them in their own PR. For additions, summarize what you searched and cite current primary documentation without exposing private sources.
- Read the affected code and callers before editing. Reproduce defects before fixing them. Keep one reviewable purpose per PR and update the affected docs with the behavior change. Cite checked evidence for results and preserve the original evidence when correcting a claim. File a dated bug for a temporary workaround.
- Keep each rule or value in one source. Read deployment and tenant differences and operator-tunable values from configuration. Store business rules as versioned, schema-validated records with actor, timestamp and change reason. Reject invalid records with the row identifier. Keep durable state in shared storage and keep modules focused, with clear names and comments that explain decisions.
- Validate inputs where data enters an API, import or configuration loader. Version contracts used by independent consumers and phase breaking changes across releases. Enforce authorization on the server, deny access by default and test each role. Paginate growing lists, avoid per-row queries and use query plans to justify indexes.
- Store instants in UTC and convert them to the user's time zone for display. Store future schedules as local time and an IANA time-zone name. Make jobs and inbound handlers safe to repeat by using deduplication keys. Set outbound call timeouts and a finite retry limit with backoff. Give users safe errors with a recovery action where available.
- Follow the [test policy](DELIVERY.md#test-policy) and [CI checks and runner rules](DELIVERY.md#checks).
- Apply the [critical-change review rule](#critical-changes-the-only-changes-that-get-a-review) when preparing a PR.
- Follow [DESIGN.md](DESIGN.md) for UI changes. Use translation catalogs and cover Arabic, right-to-left layouts and WCAG 2.2 AA.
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

Personal data handled by MasarX includes:

- Staff, tenant users and invitees, drivers, senders, recipients and customer contacts, including names, employee and contractor identifiers, account and role identifiers, memberships, phone numbers and email addresses.
- People who request a demo or apply for a tenant account, including names, email addresses, phone numbers, request and review notes, referral and campaign details, and IP hashes.
- Senders and recipients, including shipment contact details, pickup and delivery addresses and instructions, geocodes, shipment and label identifiers, tracking sessions and access history, return records, and delivery proof such as signatures, photos and recipient identity checks.
- Driver applicants and drivers undergoing verification, including government ID numbers (national ID or residence permit numbers), driving licence numbers and expiry dates, uploaded documents, and vehicle plates, identification numbers and registration documents.
- Third-party emergency contacts for drivers, including names and phone numbers.
- Driver health data, including medical certificates and pre-shift health declarations.
- Field incident reporters and affected people, including statements, photos, locations and severity for collisions, medical emergencies, theft or robbery, customer complaints, breakdowns and damage.
- Drivers and other operations staff, including qualifications, skills, shifts, hours of service, duty status, route and vehicle assignments, inspection and scan records, time-stamped location data, customer ratings, and performance and compliance events and scores.
- Customers, payees and account holders, including bank account and IBAN details and hashes, cash-on-delivery amounts and collections, and agreement, subscription, invoice, payment and settlement records.
- Support requesters and feedback respondents, including case details, attachments, message bodies, ratings, Net Promoter Scores (NPS) and free-text comments.
- People who access the service, including invitation, sign-in, password reset and session records, device and app identifiers, device verification records, push tokens, platform and version metadata, IP addresses and hashes, user agents, and audit records of user actions and changes.
- People who send or receive communications or whose records go through imports, integrations or workflows, including contact and delivery details, communication preferences and opt-outs, and personal data carried in messages, requests, responses and associated metadata.
- Marketplace applicants and participants, including legal and display names, contact details, memberships, document references and verification evidence, reviewer notes, offers and agreements, dispute titles, descriptions and resolutions, and ratings and reputation records.
- Contributors who publish or review automation assets, plan work or run tests, including account identifiers, assignments, submissions, review notes and evidence.

Keep real data in approved production databases, identity services, private object storage and protected backups. Limit any copies in approved integrations or on devices to what the feature needs. Restrict access by role and tenant. Use structured logs with request or trace IDs and identify people and records only by opaque IDs. Keep personal values, documents, payloads and tokens out of logs and fixtures. Generate consistent synthetic data for tests and examples.

Use the configured [location partition purge](supabase/migrations/202601251090_telemetry_partitioning_config_restore_v1.sql), [communications session and rate-limit cleanup](supabase/migrations/202512280020_cache_cleanup_worker_webhook_nonce.sql) and [operational record purge](supabase/migrations/20261114121100_database_lint_functions_v1.sql) for their respective records. [Public tracking sessions](supabase/migrations/202603061345_public_tracking_policy_and_service_v1.sql) use `expires_at` to end access. Expired rows remain stored. [Issue #295](https://github.com/MasarX/masarx-platform/issues/295) tracks the missing purge and the outstanding retention and deletion work for each personal-data category. Before using other personal data in production, document an approved retention period and verify deletion or anonymization from active stores, including attached objects. Include backup expiry and account for restored copies.

- Migrations are append-only. Never edit or delete a landed migration. Follow the [migration stamp and re-stamp rules](DELIVERY.md#branching-and-merging).
- Keep each release's database schema usable by the previous release's code. Ship drops, renames and narrowing changes only after an earlier release removes the code's use of the old schema shape.
- For a database function change, write a new migration with `CREATE OR REPLACE`. Start from the live catalog body using `pg_get_functiondef`, or the catalog after replaying `main` from zero. The original migration is historical. Preserve later fixes.
- Give new tables explicit `REVOKE` and `GRANT` statements and enable RLS with scoped policies. Give new functions explicit `REVOKE` and `GRANT` statements and verify their row access. State the effective grants for each new or changed function, such as `service_role` only.
- In migration PRs, list each `GRANT`, `REVOKE`, `ALTER DEFAULT PRIVILEGES` and `CREATE POLICY` by object, privilege or policy scope, and role. Reject broad schema grants, default-privilege changes, loop grants and changes to extension-managed privileges.
- After a push with migration changes to a pull request, the CI `Lint` job runs `npm run lint:db:managed-grants`. Use the exact-file, hash-bound policy in `config/ci/supabase-managed-grants.json` for reviewed dynamic grant targets. Keep `supabase/tests/pgtap/045a_definer_execute_allowlist.sql` current when `SECURITY DEFINER` execute access for `anon` or `authenticated` changes in `public` or `api`.
- New public tables follow the executor-only trusted policy, API contract view and lookup contracts checked by `supabase/tests/pgtap/0zz_ui_rpc_executor_role_v1.sql`, `supabase/tests/pgtap/0zz_api_contract_views.sql` and `supabase/tests/pgtap/0zz_no_literal_enum_checks.sql`.
- Use an isolated test database and generated data. Never copy one environment's data into another. Require a [verified production backup before every production deploy](DELIVERY.md#deploys).

## Privacy

- Keep personal names, customer identifiers and images, real data, our hosts, IPs, internal machine and agent names, the names of the tools we use, private paths and instructions, project references, email addresses, account IDs and other account details, and credentials out of public material. One exception: a tool's default prefix may start a working branch name and appear in merge commits that exist only on that branch. Squash merge and branch deletion keep it off `main`. Values the product deliberately sends to every browser are public: each environment's Supabase project URL and reference, its anon key, and its public site and form addresses. Hosts, project references and account IDs that browsers do not receive, including hosting and Cloudflare account IDs, stay private. Keep secrets out of chats, logs and source repositories. During research, use authorized read-only access and leave any credential you discover unused.
- Generate credential-shaped fixtures at runtime from synthetic values. Never commit literal credential-shaped fixtures. Keep environment files and real credentials out of version control.
- Verify that the commits you create use GitHub no-reply addresses for both author and committer. Commit authors, committers and trailers name only bots or the project's public identity, each with a no-reply address, never a real person's name or personal email. No tool-name footer in public PRs, issues or commits, and no co-author trailer except one that names a bot or the project's public identity with a no-reply address. See the [hosted squash attribution rule](DELIVERY.md#security). Keep private names and private tooling details out of commit message text. Keep generated dependencies out of Git and verify licensing before adding third-party material. Check restored content line by line before it returns to the public tree.
- Before pushing, screen the exact candidate: each new commit's message and identities, paths, added content, binary names and hashes, and the branch name. Screen PR titles and bodies and issue or comment text before publishing or editing. Stop on a hit or push refusal and report the rule and affected path privately. Keep secret scanning and push protection enabled. Follow the [exposure response](DELIVERY.md#security).
- Gap: the pre-push privacy hook still needs wiring. CI runs the privacy check on pull requests and merge groups.
