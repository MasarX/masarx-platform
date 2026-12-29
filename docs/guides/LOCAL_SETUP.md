# Local development

Use the Node.js version in the root [`.nvmrc`](../../.nvmrc) and run `npm ci --ignore-scripts` from the repository root. Use a disposable database and generated data for work that writes application state. Follow the [data safety and privacy rules](../../AGENTS.md#data-safety-and-privacy).

## Shared dependencies across worktrees

For linked worktrees on the same machine, prepare the lockfile-keyed dependency view with `npm run deps:shared`. The command hashes the exact root `package-lock.json` with SHA-256 and stores an install under `$XDG_CACHE_HOME/masarx-node-modules/<sha256>/<platform>-<arch>-abi<node-abi>` on Unix, or `%LOCALAPPDATA%\masarx-node-modules\...` on Windows. Set `MASARX_NODE_MODULES_STORE` to choose another user-owned store. The lockfile hash is the invalidation key. Native packages also include the platform, architecture, and Node ABI in the variant directory.

The first preparation runs `npm ci --ignore-scripts --no-audit --no-fund` through the Infra `t3-test-slot --install` contract when that guard is available. The guard uses its install queue, default two install slots, a 1,800-second runtime limit, nice 19, and idle I/O priority. If `t3-test-slot` is unavailable, the command falls back to the same locked `npm ci` directly. A guard timeout or failed install remains an error. Run the locked `npm ci` manually after fixing the cause when the fallback is needed.

Each checkout receives a read-only `node_modules` view. Package files use hardlinks to the store when the filesystem supports them, and read-only copies otherwise. Relative workspace links for `apps/*` and `packages/*` are recreated in the checkout so they never point at another worktree. On Unix, the store and its parents are created with user-only access. Files are mode `0444` or executable `0555`, and directories are `0555`. On Windows, the store lives under the current user cache profile and uses the profile ACL. Do not write, patch, or run an installer inside the shared tree. If a tool needs a writable dependency tree, remove the managed view with `rm -rf node_modules` after checking its marker, then use the regular local install fallback. Windows hosts that deny dependency symlinks must enable Developer Mode or use the regular `npm ci` fallback.

To invalidate one entry, remove the managed checkout view and its matching store directory. The status command prints the exact location. For example, run `npm run deps:shared:status`, remove the reported `<store>/<sha256>/<variant>` directory, then run `npm run deps:shared` again. A changed lockfile automatically selects a new entry. Never remove a store while another install is running. If the command reports an unmanaged `node_modules`, leave it in place and either remove it yourself after checking its contents or use the regular `npm ci` fallback.

Tool caches stay writable outside the dependency view. Jest uses `.cache/jest` locally or `RUNNER_TEMP`, Console V2 Vite uses `apps/console-v2/.cache/vite`, FieldOps Metro uses `apps/fieldops/.cache/metro` and its existing `.metro` runtime area, and the Metro launcher sets Babel's cache path to `apps/fieldops/.cache/babel.json`. CI may override these with its temporary cache directories.

Run lint, format, and targeted tests before pushing; see [DELIVERY.md](../../DELIVERY.md#checks).

Run the application you are changing from the repository root.

| Application | Command |
| --- | --- |
| Console V2 | `npm run dev:console:v2` |
| Console | `npm run dev:console` |
| Portal | `npm run dev:portal` |
| FieldOps | `npm run dev:fieldops` |
| Landing site | `npm run dev:landing` |

Use separate backend configuration for each isolated checkout. Verify the configured database and API target before seeding data, applying migrations, or running integration tests. The [testing guide](TESTING_GUIDE.md) identifies which suites require a backend.

Run `npm run local:gc` from an isolated checkout to discard its local Supabase stack and Docker volumes. `npm run workspace:reset` performs the same teardown before clearing the workspace's local configuration and temporary files.

The standalone local database scripts use a container name and ownership label derived from the worktree. They preserve legacy containers whose names contain only the workspace name because those names can be shared by several worktrees.

The `privileged_session_assurance` feature flag controls whether the Data API requires authenticator verification for privileged sessions. The current migration enables it by default, so privileged users must sign in to Console V2, Console, or Portal, then use the setup QR code or manual key to add the account to an authenticator app. Enter the six-digit code to finish setup or verify a subsequent sign-in. The Supabase Auth [configuration](../../supabase/config.toml) sets the password minimum for new and changed passwords.

Local Auth has public sign-up turned off. Create accounts with an invitation or the admin API; `auth.signUp` is refused.

## Authenticator rollout and rollback

Qualify privileged enrollment, repeat sign-in, ordinary sessions, invitation activation, and Edge requests on an isolated non-production target before each environment rollout. The migration activates the requirement. The feature flag remains available as an audited emergency rollback control. This affects the Data API and the three associated table policies, including the UI executor. Verify Storage and Realtime separately.

If privileged access fails, an operator with a verified session can turn the flag off. If no operator can sign in, use the approved database operation for the affected environment and record the incident, before and after values, actor, and reason. The row can be disabled without changing grants, removing policies, or restarting PostgREST.

```sql
UPDATE public.feature_flags
SET enabled = false, updated_at = now()
WHERE name = 'privileged_session_assurance'
  AND scope_type = 'global'
  AND scope_id IS NULL
RETURNING name, enabled;
```

Verify one row returns with `enabled = false`, then verify a privileged synthetic session and the application rollback. To recover an individual lost authenticator, have support verify the account owner's identity and route the reset through a separately authorized Auth administrator. Reset only the confirmed lost factor, revoke the affected sessions, and confirm fresh enrollment and verification. Keep the setup key and recovery evidence out of logs.

## Application entry points

| Area | Entry point |
| --- | --- |
| Console V2 operations console | [`apps/console-v2/src/App.tsx`](../../apps/console-v2/src/App.tsx) wires the router and app providers. |
| Next.js console | [`apps/console/app/layout.tsx`](../../apps/console/app/layout.tsx) defines the root layout. |
| Tenant portal | [`apps/portal/app/layout.tsx`](../../apps/portal/app/layout.tsx) defines the root layout. |
| FieldOps mobile app | [`apps/fieldops/App.tsx`](../../apps/fieldops/App.tsx) defines the root. |
| Shared web code | [`apps/shared/app-layout.tsx`](../../apps/shared/app-layout.tsx) defines the shared layout. |

## Command reference

Follow the [workstation verification rules](../../AGENTS.md#commands) when using these commands. See the [testing guide](TESTING_GUIDE.md#hosted-suite-coverage) for verification commands.

- Lint: `npm run lint:frontend`, `npm run lint:structure`, `npm run lint:commands`, `npm run lint:docs:ssot`, `npm run lint:db` and `npm run lint:db:managed-grants`. Structure lint requires readable, valid rules and Supabase configuration, successful Git file listings, and readable migration inputs. A Git-reported migration deletion may leave its file absent.
  The docs checker reports `local_link_outside_repo` when a local link in a registered document resolves outside the checkout.
  Frontend lint requires a valid [policy file](../../config/lint/frontend-lint.json). Errors name the file and identify the invalid field or list entry when applicable.
- Format Console V2: `npm --prefix apps/console-v2 run format`.
- Typecheck: `npm run typecheck:frontend`, `npm --prefix apps/console-v2 run typecheck`, or `npm run typecheck:fieldops`.
- Build: `npm run build` from the Console, Console V2 or Portal app directory, or `npm run build:landing` from the root. Landing builds require esbuild and report the source asset and diagnostic when minification fails.

After updating either npm lockfile, run `node scripts/tooling/third-party-notices.js --write` from the repository root to refresh the package table in [THIRD-PARTY-NOTICES](../../THIRD-PARTY-NOTICES). The table reports `Not declared` when the lockfile has no license field. Use `--check` to verify the table.

## Local deploy workflow tests

The outbound wake suite runs `jq` inside Bash. Install a checksum-verified `jq` binary and put it on the PATH inherited by the test command. Run the preflight and focused suite from the repository root.

On Windows, use the same Git for Windows Bash that the suite starts.

```powershell
$gitBash = Join-Path $env:ProgramFiles 'Git/bin/bash.exe'
& $gitBash --noprofile --norc -c 'jq --version'
if ($LASTEXITCODE -ne 0) {
    throw 'Install jq and make it available on the Git Bash PATH.'
}
npm run test:unit -- --runInBand --runTestsByPath tests/unit/ops/outbound-wake-deploy.test.js
```

On other platforms, check `jq` through the Bash executable on PATH.

```bash
bash --noprofile --norc -c 'jq --version' &&
  npm run test:unit -- --runInBand --runTestsByPath tests/unit/ops/outbound-wake-deploy.test.js
```

## Local label rendering over HTTP

Set `EDGE_ENVIRONMENT=local` and `LABEL_RENDERER_INVOKE_URL` in the local Edge runtime. In the isolated database, have a database superuser set `app.local_label_renderer_url` to the same exact URL with `ALTER DATABASE <local_database> SET app.local_label_renderer_url = '<local_invoke_url>'`. Use that URL in the global `label_provider` settings and configure the signing key and gateway JWT for the local project. The URL must end in `/functions/v1/label-renderer`. Set this database parameter before running `0zz_label_renderer_url_policy_v1.sql` locally.
