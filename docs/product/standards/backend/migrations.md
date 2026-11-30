## Database migration best practices

- **Reversible Migrations**: Always implement rollback/down methods to enable safe migration reversals
- **Small, Focused Changes**: Keep each migration focused on a single logical change for clarity and easier troubleshooting
- **Zero-Downtime Deployments**: Consider deployment order and backwards compatibility for high-availability systems
- **Separate Schema and Data**: Keep schema changes separate from data migrations for better rollback safety
- **Index Management**: Create indexes on large tables carefully, using concurrent options when available to avoid locks
- **Naming Conventions**: Use clear, descriptive names that indicate what the migration does
- **Version Control**: Always commit migrations to version control

## MasarX migration rules

- Migrations are append-only. Never edit or delete a landed migration. Follow the [migration stamp and re-stamp rules](../../../../DELIVERY.md#branching-and-merging).
- Release compatibility of the schema is a [hard limit in AGENTS.md](../../../../AGENTS.md#must-follow-coding-rules).
- For a database function change, write a new migration with `CREATE OR REPLACE`. Start from the live catalog body using `pg_get_functiondef`, or the catalog after replaying `main` from zero. The original migration is historical. Preserve later fixes. Some migrations patch live bodies in place (`pg_get_functiondef` with `replace` and `EXECUTE`), and catalog-wide loops over `pg_proc` rewrite many functions (for example `202605040440` and the search_path reconcile loops); grep for both and check the replayed body before writing it.
- Grant a role to the migrating user with `EXECUTE format('GRANT <role> TO %I', current_user)`, never `GRANT <role> TO CURRENT_USER`, which crashed the hosted CI Postgres (#903). When a pgTAP shard reports that the server closed the connection, read its postgres log artifact for "terminated by signal" before blaming the runner.
- Give new tables explicit `REVOKE` and `GRANT` statements and enable RLS with scoped policies. Give new functions explicit `REVOKE` and `GRANT` statements and verify their row access. State the effective grants for each new or changed function, such as `service_role` only.
- In migration PRs, list each `GRANT`, `REVOKE`, `ALTER DEFAULT PRIVILEGES` and `CREATE POLICY` by object, privilege or policy scope, and role. Reject broad schema grants, default-privilege changes, loop grants and changes to extension-managed privileges.
- After a push with migration changes to a pull request, the CI `Lint` job runs `npm run lint:db:managed-grants`. Use the [exact-file, hash-bound policy](../../../../config/ci/supabase-managed-grants.json) for reviewed dynamic grant targets. Keep [the definer execute allowlist](../../../../supabase/tests/pgtap/045a_definer_execute_allowlist.sql) current when `SECURITY DEFINER` execute access for `anon` or `authenticated` changes in `public` or `api`.
- New public tables follow the executor-only trusted policy, API contract view and lookup contracts checked by the [UI RPC executor check](../../../../supabase/tests/pgtap/0zz_ui_rpc_executor_role_v1.sql), [API contract view check](../../../../supabase/tests/pgtap/0zz_api_contract_views.sql) and [lookup check](../../../../supabase/tests/pgtap/0zz_no_literal_enum_checks.sql).
