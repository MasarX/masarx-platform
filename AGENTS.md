# MasarX: rules for agents

Where this file and the code or configuration disagree, the code wins; fix this file in the same PR.

## Project facts

- Repo: https://github.com/MasarX/masarx-platform (`main`)
- Environments: `ci` and `dev` active; `stg` and `prod` configured and paused ([DELIVERY.md](DELIVERY.md#environments)).
- Key docs: [DELIVERY.md](DELIVERY.md), [DESIGN.md](DESIGN.md), [LOCAL_SETUP.md](docs/guides/LOCAL_SETUP.md), [TESTING_GUIDE.md](docs/guides/TESTING_GUIDE.md).

## Product and architecture

MasarX is a multi-tenant last-mile delivery platform where operators, 3PLs, and clients manage shipments, warehouse activity, driver field execution, and customer tracking in Arabic and English (including full RTL).

**Core invariants:**

- **Multi-tenant isolation:** enforce tenant, client, and role access on the server (Postgres RLS, grants, Edge auth); never trust the client and deny by default.
- **Configuration over code:** tenant and client differences live in versioned mappings, workflows, policies, SLAs, and templates; record the winning definition with each decision.
- **One shipment record:** Console (`apps/console`, `apps/console-v2`), Portal (`apps/portal`), FieldOps (`apps/fieldops`), and public tracking (`apps/landing`) share server-side read/write contracts.
- **Arabic and English everywhere:** every screen, message, and document supports both locales with RTL layouts.

**Single sources of truth:**

- Schema, functions, grants, and RLS: ordered append-only history in `supabase/migrations/`.
- Edge Functions inventory: `config/edge/functions.json`.
- Hosted CI change selector: [`scripts/ci-hosted/changes.cjs`](scripts/ci-hosted/changes.cjs) and [`config/ci/deploy-surfaces.json`](config/ci/deploy-surfaces.json).

## Commands

- Install: `npm ci --ignore-scripts` (Node version in `.nvmrc`; see [LOCAL_SETUP.md](docs/guides/LOCAL_SETUP.md#command-reference)).
- Shared worktree install: `npm run deps:shared` (lockfile-SHA256 keyed, read-only hardlink/copy view; see [LOCAL_SETUP.md](docs/guides/LOCAL_SETUP.md#shared-dependencies-across-worktrees)). Use `npm run deps:shared:status` to inspect the store and invalidate only the matching entry.
- Lint & format: `npm run lint:source`, `npm run lint:frontend`, `npm run format:check`, `npm run lint:docs:ssot`.
- Typecheck: `npm run typecheck:frontend`, `npm run typecheck:fieldops`.
- Unit & UI tests: `npm run test:unit -- --runTestsByPath <file>`, `npm run test:ui -- --runTestsByPath <file>`.
- E2E tests: `npm run test:e2e -- --project=<app> <spec>` ([TESTING_GUIDE.md](docs/guides/TESTING_GUIDE.md#run-one-test-file)).
- Local impact/strict suites: `npm run ci:local:impact -- --base-ref origin/main`, `npm run ci:local:strict`, [VERIFICATION.md](docs/guides/VERIFICATION.md).

## Coding rules

1. **Isolated test data:** never copy one environment's data into another; use an isolated disposable DB and synthetic/generated fixtures.
2. **Server-enforced access:** deny by default on the server and cover role boundaries with pgTAP (`supabase/tests/pgtap/`).
3. **Rollback-safe append-only migrations:** never edit landed migrations; add new columns/shapes first and only drop/narrow after the prior release stops using them ([migration rules](docs/product/standards/backend/migrations.md#masarx-migration-rules)).
4. **Focused changes:** read affected code and callers first, prefer reuse and deletion over speculative abstraction, fix root causes, and update docs and tests with behavior changes ([conventions](docs/product/standards/global/conventions.md#configuration-contracts-and-runtime), [UI rules](DESIGN.md#9-rules)).
5. **Owner approval required for:** production deploys, paid services/spend, destructive real-data operations, owner-only access changes, and making private material public.

## Anti-Over-Engineering

- Never add custom agent hooks, git/gh publication wrappers, standing multi-lead schedules, or process-policing CI checks without an explicit owner request.
- No Prevention Decision Ladder: fix product bugs with product tests; never turn one-off LLM slips into permanent governance scripts or prompt bloat.
- Rely on native GitHub controls (branch rulesets, Secret Scanning, Push Protection, Environments) and OS/IAM environment isolation rather than custom Python/Node guards.
- Use plain `git` and `gh` directly.


## Workflow model

- Keep the repository aligned with the three-role workflow model: fast `ci-gate` for pull requests, the main full-suite/deploy workflow for `main`, and [`scheduled-security-health.yml`](.github/workflows/scheduled-security-health.yml) for scheduled CodeQL, package retention, and deep health/security checks.
- Migrate scheduled checks into the scheduled workflow with least-privilege permissions and full SHA-pinned actions. Retire one-off diagnostic, probe, sweep, and cache schedules while preserving reusable operator scripts under `scripts/`. Keep required check names stable until branch rulesets and open pull requests are migrated.
- OIDC is the preferred deployment credential path. Vercel, Cloudflare, and Supabase provider-side federation is not evidenced in this repository, so environment-scoped tokens remain a reviewed deviation until configured. Review date is **2027-03-31**.

## Data safety and privacy

- Keep chats, logs, commits, and fixtures free of real credentials, `.env` files, and customer data; generate credential-shaped test fixtures synthetically at runtime.
- See [DATA_SAFETY.md](docs/guides/DATA_SAFETY.md), [role-access-matrix.md](docs/security/role-access-matrix.md), and [DELIVERY.md](DELIVERY.md#security).
