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
- When a migration writes a versioned setting, call the actor-aware `public.upsert_settings_value_v1` overload and pass `p_system_actor` as `migration:<file name>`. User-initiated requests record the authenticated requester through the settings approval flow.
- Release compatibility of the schema is a [hard limit in AGENTS.md](../../../../AGENTS.md#must-follow-coding-rules).
- For a database function change, start from the live catalog body using `pg_get_functiondef`, or the catalog after replaying `main` from zero. Preserve later fixes. Write the full `CREATE OR REPLACE FUNCTION` statement and its explicit `REVOKE` and `GRANT` statements as static SQL in a new migration. Never `EXECUTE` SQL derived from the catalog at apply time.
- Give new tables explicit `REVOKE` and `GRANT` statements and enable RLS with scoped policies. Give new functions explicit `REVOKE` and `GRANT` statements and verify their row access. State the effective grants for each new or changed function, such as `service_role` only.
- In migration PRs, list each `GRANT`, `REVOKE`, `ALTER DEFAULT PRIVILEGES` and `CREATE POLICY` by object, privilege or policy scope, and role. Reject broad schema grants, default-privilege changes, loop grants and changes to extension-managed privileges.
- After a push with migration changes to a pull request, the CI `Lint` job runs `npm run lint:db:managed-grants`. Use the [exact-file, hash-bound policy](../../../../config/ci/supabase-managed-grants.json) for reviewed dynamic grant targets. Keep [the definer execute allowlist](../../../../supabase/tests/pgtap/045a_definer_execute_allowlist.sql) current when `SECURITY DEFINER` execute access for `anon` or `authenticated` changes in `public` or `api`.
- On added or changed active migrations, the same lint checks top-level PL/pgSQL `DO` blocks and PL/pgSQL routines reached from migration statements through same-file calls. It flags computed `EXECUTE` in a checked body that reads catalog definitions or receives a catalog definition directly as a call argument. Put owner checks and other catalog reads for verification in their own block. The lint does not trace catalog values stored in one body and loaded in another or catalog reads written inside an `EXECUTE` string.
- The [deploy screen](../../../../DELIVERY.md#deploys) applies its destructive- and dynamic-SQL checks to `DO` blocks and same-file routines that a migration calls, including transitive calls. The shared tracker collects definitions recursively from statements, block and routine bodies, literal `EXECUTE` SQL, and literal `format` templates that the screen can render. Going beyond the collection depth limit fails the lint for changed migrations and holds a pending migration for hash-bound approval. Calls written inside an `EXECUTE` string or made through a parameter default, operator, aggregate or trigger are outside its coverage.
- New public tables follow the executor-only trusted policy, API contract view and lookup contracts checked by the [UI RPC executor check](../../../../supabase/tests/pgtap/0zz_ui_rpc_executor_role_v1.sql), [API contract view check](../../../../supabase/tests/pgtap/0zz_api_contract_views.sql) and [lookup check](../../../../supabase/tests/pgtap/0zz_no_literal_enum_checks.sql).
