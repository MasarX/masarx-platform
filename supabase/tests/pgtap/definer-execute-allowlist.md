# SECURITY DEFINER EXECUTE allow-list

The SQL allow-list in `045a_definer_execute_allowlist.sql` covers effective
`EXECUTE` for `anon` and `authenticated` on SECURITY DEFINER functions in
`public` and `api`. `PUBLIC` and inherited grants count even when the caller
has no schema `USAGE`. Each row records an exact function signature, the allowed
roles, a reason and the function owner.

Use the schema-qualified signature with the exact argument types. CI prints
the signature for an unlisted grant and resolves the allow-list entries to
function OIDs.

Bundles that add a definer function callable by `anon` or `authenticated` must
add an explicit `GRANT EXECUTE` to each intended caller role and an allow-list
entry with a reason. Revoke any broader grant. A PR that revokes EXECUTE from
any listed role must remove that role from the entry in the same PR or CI
fails with the signature and role. Delete the entry when removing its last
role. CI also fails on entries for functions that were dropped or are no
longer SECURITY DEFINER.

`045b_public_function_execute.sql` separately requires zero PUBLIC EXECUTE
grants on application functions in both schemas, including SECURITY INVOKER
functions and functions with a null ACL. The fixtures roll back after checking
that PostgreSQL's built-in PUBLIC default and grants inherited through role
membership reach the catalog checks. The policy uses per-signature revokes
and grants in migrations. The default privilege change in the fixture lasts
only for the test transaction.

Reasons prefixed with `audit-static:` come from the static audit model. The
original hosted grant diagnostics omitted function owners, so those owner
values are marked `unverified`. The `reviewed:` prefix identifies per-function
caller review. Every remaining client-role entry has an evidence-backed reason.

The import prepare helper `public.tabular_import_prepare_base_v1(jsonb)`
retains `service_role` EXECUTE. Authenticated imports reach it through the
SECURITY DEFINER prepare wrapper, which applies the import permission checks.

## Caller evidence

Trace a client request from the call site through the exact overload in
`api`. Check generated wrappers as well as literal declarations. An invoker
uses the caller's privileges. A definer uses its owner's privileges for nested
calls, so a successful request through a definer only establishes the caller's
need for the outer RPC. Check each role separately.

| Caller | Contract and rollback-only tests |
| --- | --- |
| [Console V2 Dispatch](../../../apps/console-v2/src/lib/data-source/dispatch.ts) | The adapter named v1 sends `p_args` to the [v2 JSON RPC](../../migrations/202605020200_w44_rpc_v2_normalizations.sql). The [policy test](0zz_policy_caller_check_871.sql) checks the action, typed v1 compatibility, anonymous denial and tenant boundaries. |
| [Workflow step editor](../../../packages/ui/src/workflow-template-steps-builder.tsx) | [The UI client](../../../packages/api/src/ui-client.ts) calls the [generated invoker](../../migrations/202602021319_api_ui_rpc_contract_layer.sql). The [reorder test](0zh_ui_reorder_resource.sql) checks the stored order, then revokes implementation access within the transaction and repeats the call. |
| [Import route](../../../apps/shared/resource-import-route.ts) | [Cancellation](../../migrations/202610190900_tabular_import_cancellation_lineage_v1.sql) requires a reason. The [operator test](0zz_portal_shipment_import_permission.sql) verifies the one-argument compatibility error and proves that revoking only that implementation leaves the two-argument call usable. |

The [renderer](0zz_label_renderer_scope.sql) and [marketplace](0zz_marketplace_caller_check_872.sql)
tests exercise the generated API entry points under their caller roles.
The [operations fixture](0zz_console_v2_operations_execution_gaps_v1.sql) checks
the scoped COD and route summaries through their definer wrappers.
Results for an API entry point apply to that schema and signature only.

## Permission-check ratchet

`045e_definer_permission_ratchet.sql` uses the authenticated subset of
045a's effective EXECUTE scope. It excludes the test’s reviewed no-check rows
and the exact overload `public.verify_fieldops_otp_v1(text,text)` pending
[retirement in #617](https://github.com/MasarX/masarx-platform/issues/617).

Delegating to another function does not count as a direct permission check.
For example, `public.resolve_fieldops_tasks_v2(text,jsonb)` uses authorized
v1 rows but remains in the count. A body qualifies only if it directly calls
one of the helpers listed in the test:
`assert_capability_v1`, `user_has_permission_v1`, `user_has_capability_v1`,
`user_has_resource_capability_v1` or `organization_profile_assert_writer_v1`.
See the [test header](045e_definer_permission_ratchet.sql) for source matching
limits. The check reports aggregate counts only.

Add a reviewed no-check row only for a function that is safe without a
permission helper, using its exact schema-qualified `regprocedure` signature
and a one-line reason that shows why it is restricted to caller-owned or
otherwise non-sensitive data. Changes to the no-check list require critical
review. A fix PR lowers the ratchet baseline by the number of functions it
fixes in that PR.

## Limits

- Approval is keyed by signature. `CREATE OR REPLACE` keeps the approval even
  when the function body changes.
- The owner column is informational. The guard does not verify it.
- Procedures (`prokind = 'p'`) are outside the guard's scope.
- Extension-owned functions are out of scope. Extensions are reviewed separately.

## pgTAP mutations

Hosted pgTAP checks the real catalog first. In the same transaction it
creates a throwaway definer with EXECUTE for `authenticated`, then verifies
that the unlisted-grant check returns that grant and the stale-role check
returns `anon` when both roles are listed. With only `authenticated` listed,
both checks must return no rows for that signature. A second fixture calls a
function through an inherited grant and repeats the call after revocation,
expecting SQLSTATE `42501`. The planted assertions query only the fixture
signatures. The transaction rolls back the functions, their grants and the
temporary allow-list.

On a disposable database, insert a synthetic SECURITY DEFINER function in
`public` or `api` inside the test transaction just before the assertion. Revoke
`EXECUTE` from `PUBLIC`, `anon` and `authenticated`, then grant it to one
caller role. Expect a failure naming the signature and role. Add an entry for
that signature and role and expect a pass. Grant the other role and expect a
failure naming the additional role. An entry for a different overload must
also fail. With a valid entry, drop the function, switch it to SECURITY INVOKER
or revoke EXECUTE from one listed role while another retains it in separate
runs. Expect the stale check to name the signature, role and why the entry
is stale. Use a temporary copy of the test for mutations and roll back.

## Hosted catalog findings

The initial hosted replay reported unlisted grants and corrected signature spellings.
The batch migrations removed unsupported client-role access from the legacy
onboarding helpers and the typed credential-rotation/import overloads. The final
reconciliation migration applies the same per-signature rule to the remaining
legacy `public` functions. Eight signatures retain client execution because current Marketplace callers invoke
them directly. Authenticated execution also remains for
`public.workflow_template_scope_contract_valid_v1(text,uuid)`,
`public.resolve_settings_row_from_context(text,jsonb)`,
`public.resolve_tabular_import_policy_v1(jsonb)`, and
`public.resolve_ndr_branch_next_action_v1(uuid,uuid,uuid,text,text,text,text,text,text,jsonb)`,
`public.resolve_ndr_branch_next_action_v2(jsonb)`, and
`public.get_root_scope_type_key_v1()`,
`public.resolve_webhook_ingest_policy(uuid)`, and
`public.integration_plugin_scope_belongs_org_v1(text,uuid,uuid)` because their existing workflow,
sender, resource-import, route-execution, NDR policy, scope-hierarchy, Mapping
Studio policy-readback and API-route RLS contracts require it. The route scan implementation helper retains only
`service_role` execution because authenticated callers use the guarded
`api.route_run_scan_out_reconciliation_v1(uuid)` wrapper. All other reconciled signatures retain only the owner and
`service_role` operational path.

The eight retained Marketplace direct-caller signatures are listed in the allowlist
test and checked against the exact overloads. The workflow scope validator, settings context resolver,
resource-import policy, route reconciliation, NDR policy, scope hierarchy,
webhook policy readback and API-route RLS are covered by their existing
access-boundary tests. The
migration does not alter global default privileges.

## Feature flag implementation entries

| Catalog signature | Roles | Disposition |
| --- | --- | --- |
| `public.bulk_toggle_feature_flags_v1(jsonb)` | authenticated | reviewed: caller check assert_capability_v1 feature_flags.write platform scope (SEC-DEFINER-3) |
| `public.create_feature_flag_v1(jsonb)` | authenticated | reviewed: caller check assert_capability_v1 feature_flags.write platform scope (SEC-DEFINER-3) |
| `public.engage_kill_switch_v1(jsonb)` | authenticated | reviewed: caller check assert_capability_v1 feature_flags.write platform scope (SEC-DEFINER-3) |
| `public.release_kill_switch_v1(jsonb)` | authenticated | reviewed: caller check assert_capability_v1 feature_flags.write platform scope (SEC-DEFINER-3) |
| `public.set_rollout_v1(jsonb)` | authenticated | reviewed: caller check assert_capability_v1 feature_flags.write platform scope (SEC-DEFINER-3) |
| `public.toggle_feature_flag_v1(jsonb)` | authenticated | reviewed: caller check assert_capability_v1 feature_flags.write platform scope (SEC-DEFINER-3) |
| `public.update_feature_flag_v1(jsonb)` | authenticated | reviewed: caller check assert_capability_v1 feature_flags.write platform scope (SEC-DEFINER-3) |
