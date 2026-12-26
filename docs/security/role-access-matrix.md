# Server role access matrix and privacy scan disposition

The server denies access by default. A request needs an exposed entry point, a grant for the calling role and the applicable row scope or capability. The SQL role `authenticated` carries the caller identity. Tenant, platform, client and sender define the data scope for that identity. Some operations also require an active business role or a named capability. The application checks authorization before using a privileged service role on a caller's behalf.

The evidence below identifies assertions in the repository. [Issue #300](https://github.com/MasarX/masarx-platform/issues/300) tracks hosted verification against the exact candidate. The [previous request-path checkpoint](https://github.com/MasarX/masarx-platform/issues/300#issuecomment-7163329007) records an unsuccessful hosted candidate and historical catalog evidence. Use the [test guide][test-guide] for the disposable database replay.

## Data API and shipment access

| Boundary and caller | Allowed and denied on the server | Repository evidence |
| --- | --- | --- |
| PostgREST schema exposure | The [Supabase configuration][supabase-config] exposes `api`. Requests selecting `public`, `qa` or `graphql_public` are rejected with `PGRST106`. GraphQL is disabled. | [PostgREST schema boundary][postgrest] and [GraphQL endpoint boundary][graphql] integration tests. The [cloud hardener](../../scripts/ops/workspace/harden-data-api.js) requires HTTP 406 with `PGRST106` naming `graphql_public` on `/graphql/v1`. It retries a transient network failure once and fails on any unexpected response. |
| Shipments and linked tables, `anon` | No direct shipment read, insert, update or delete. Direct reads of linked organizations, clients, senders, recipients, addresses and shipment actions are denied. Public tracking uses its own session-scoped Edge path. | [Shipment ACL and RLS][shipment-acl], [linked table grants][direct-grants] and [tracking proof sessions][tracking-proof] |
| Shipment read and write, `authenticated` | Grants permit direct reads of the tested tables. Shipment read and write policies apply row scope. A grant by itself gives no cross-tenant access. | [Shipment ACL and RLS][shipment-acl] and [linked table grants][direct-grants] |
| Tenant scope | The signed-in tenant sees its organization, clients, shipments and shipment actions. Other organizations and their shipments are excluded. | [Scope matrix pgTAP][scope-matrix] and [shipment RLS integration][shipment-rls] |
| Tenant roles and capabilities | `ops_admin` has shipment read and label reprint at tenant scope. `client_admin` has shipment read at client scope and lacks manual-review read, warehouse scan and label reprint capabilities. The FieldOps assigned driver needs the active role and assignment for stop detail. A supervisor can use the tested supervisory path with its scope checks. | [Capability policies][capabilities] and [FieldOps active role checks][fieldops-role] |
| Platform scope | A platform-scoped identity can read shipments and shipment actions across the organizations in the fixture. Individual operations still apply their capability or role checks. | [Scope matrix pgTAP][scope-matrix] and [shipment RLS integration][shipment-rls] |
| Client scope | The signed-in client sees its shipments, recipients and shipment actions. Another client's shipments and recipients are excluded, including those in the same tenant. | [Scope matrix pgTAP][scope-matrix] and [shipment RLS integration][shipment-rls] |
| Shipment create, Portal roles | `sender_user` and `client_admin` hold `shipments.create`. It adds a shipment in the caller's own client or sender scope with recipient, address and cash on delivery. Another sender, another client, another tenant, an inactive sender and a tenant-scoped holder are denied. It gives no edit, amend, cancel, status change or delete. Recipient details entered for a sender are kept separate from other senders' entries for the same phone number. | [Portal sender create pgTAP][portal-create] |
| Shipment file import, Portal roles | `shipments.create` also accepts a file of shipments. Client and sender come from the session. Columns for status, tracking number, owner and record ids are ignored, and rows only add shipments. A caller reaches only the runs it prepared; another person's run, saved tenant mappings and every other import resource are denied. For any import, the source file must be one the caller uploaded to `tabular-imports`, and client and sender users reach only runs of their own client or sender. | [Portal import pgTAP][portal-import] and [client file and label scope pgTAP][client-files] |
| Sender scope | The signed-in sender sees its shipments and their linked recipients, origin and destination addresses and shipment actions. The fixture excludes another sender's linked rows. | [Scope matrix pgTAP][scope-matrix] and [shipment RLS integration][shipment-rls] |
| Shipment recipient | `shipment_set_recipient_v1` needs `shipments.write` and the caller's shipment scope, plus `recipients.write` to create a recipient. It refuses `anon`, recipients of another tenant or client, recipients a sender cannot see, and shipments locked for amendment. | [Shipment recipient pgTAP][shipment-recipient] |
| Pickup window | `pickup_request_reschedule_v1` needs `shipments.write` in the tenant of the request, as creating a pickup request does. A failed request opens again and its open rescheduling task is completed. It refuses `anon`, client and sender users, another tenant, requests that are no longer open, and requests in a wave that has started. | [Pickup reschedule pgTAP][pickup-reschedule] |
| Home figures | `ui_dashboard_period_figures_v1` counts one tenant's records over a period. It needs a tenant or platform user, and leaves out shipments without `shipments.read`, exceptions without `tasks.read` and runs the caller cannot list. It refuses `anon`, client and sender users and another tenant. | [Home figures pgTAP][home-figures] |
| Events that start workflows | `ui_list_workflow_events_v1` lists the events and whether each can be changed. It runs with the caller's own access and refuses `anon`. | [Workflow events pgTAP][workflow-events] |
| Portal support contacts | `ui_support_contacts_v1` returns the support WhatsApp, phone and email of the caller's own sender, client or organization, and nothing else from `support_policy`. It refuses `anon` and returns nothing without `console_metadata.read`. Changing them is a settings change: it needs `system.write` and an approval. | [Support contacts pgTAP][support-contacts] |
| FieldOps writes | Rescheduling a stop needs the run's assigned driver with `tasks.read` and `tasks.complete`, or `routes.write` with both. A damage hold needs the assigned driver with `tasks.complete`, or `hold.write`, and a parcel of the tenant. A hold decision needs `hold.write`. The hold queue needs `hold.read` or `hold.write`; without them a user sees only the holds they reported. An incident may only name a stop of the tenant. Client and sender users are refused. | [FieldOps write access pgTAP][fieldops-write] |

## Operational data and privileged callers

| Boundary | Allowed and denied on the server | Repository evidence |
| --- | --- | --- |
| Accounts and invitations | Nobody can register themselves: [local Auth][supabase-config] keeps public sign-up off, and the sign-in screens never create an account and show one message for every address. The `tenant-user-invite` function takes the link address from the server, requires the emailed link unless a platform operator skips it, and allows 30 invitations per person and 100 per organization in an hour. Every refusal returns the same code, so it does not say where an address already belongs. A login that was never confirmed or used, and has no membership, can be invited; the person still opens the emailed link and sets a new password. | [Invitation pgTAP][tenant-invite], [organization lifecycle pgTAP][tenant-admin-lifecycle] and [handler tests][tenant-admin-functions] |
| Manual review | An authenticated tenant sees its own `manual_review_tasks`. The scope test also checks client, sender and platform fixture rows. Resolving a task requires `manual_review.resolve`. The RPC rejects the tested client and allows the tested operations user. | [Tenant isolation][manual-rls], [scope matrix pgTAP][scope-matrix] and [resolve capability][manual-resolve] |
| Customer change requests | A signed-in `sender_user` with `customer_shipment_changes.request` can open an amend request and read request status only for shipments of its own sender. Another sender in the same tenant and another tenant get the same not-found answer. Client, tenant and platform callers, and `anon`, are denied. The request is a customer change review case that a tenant operator with `manual_review.resolve` decides; the sender cannot decide it, and submitting never writes the shipment. The sender read omits the recipient's input and review reason on recipient requests. | [Sender change request pgTAP][sender-change-request] |
| Tenant administration | Suspending, reactivating, closing and erasing an organization, and the list of organizations with their health, need platform scope with `organizations.write` (`organizations.read` to look). Staff cannot act on their own organization. A tenant user with `organizations.write` can schedule or cancel the closure of its own organization and export its data. While an organization is suspended or closed, its users have no access and its webhooks are refused. Its workflow runs, schedules, imports and outgoing calls wait until it is reactivated. Erasing removes personal data and every stored file, including delivery photos, and keeps shipments, finance and audit rows. The storage policies let the staff member who erases delete only the files that the database listed for that erasure. | [Tenant lifecycle pgTAP][tenant-lifecycle], [paused work pgTAP][paused-work] |
| Support access | Platform staff with `organizations.write` can open one organization for a limited time, with a reason. During the visit they have the scope of that organization only, their own identity stays on every record, and the organization sees the visit. A visit can only read unless it was opened with changes allowed. The database request guard and the storage policies enforce that. Support staff cannot export or close the organization they visit. | [Tenant lifecycle pgTAP][tenant-lifecycle] |
| Workflows | Organization accounts see their organization's workflow runs. Client and sender accounts see only runs that name their own client or sender, and none started by another run. They can close only runs they see. A run trigger fires only for runs of its own organization, client or sender. The RLS test denies the second organization's runs. Separate capability checks cover workflow writes. | [Run scope pgTAP][run-scope], [close and trigger scope pgTAP][run-writes], [Operational RLS integration][ops-rls] and [capability policies][capabilities] |
| Workflow templates | `workflows.write` changes only templates in the caller's own scope: a client or sender user cannot change a template of the whole tenant. Shared (global) templates and their steps need a platform user, in the RPCs and in RLS. Other users copy a shared template. Intake and follow-up actions start only shared templates or those of the organization, client or sender of the source, and a context patch cannot move a run to another organization. | [Template scope pgTAP][template-scope] and [intake template scope pgTAP][intake-template] |
| Provider credentials | A tenant can replace, bind or revoke only credentials it stored, also under a platform provider, and only organization-wide accounts can do so. An outbound job uses a provider and credential of its own organization or the platform. The credential is attached only when the job URL has the origin of the operation template or of the provider's configured base URL. A refused job fails for good with `outbound_provider_outside_organization`, `outbound_credential_not_allowed` or `outbound_credential_origin_mismatch`. | [Credential ownership pgTAP][credential-owner] and [outbound credential scope pgTAP][outbound-credential] |
| Workflow bindings and webhook rules | A binding is written and simulated only for a scope the caller can see, and only organization accounts write the organization's binding. The shared registry of binding keys changes for platform accounts only, so a tenant cannot switch a stage off for others. A webhook rule names only shared templates and mappings or those of the source's organization. A run that names no organization is visible to platform accounts only. Reordering steps follows the template write rule. | [Workflow configuration pgTAP][workflow-config-scope] and [reorder pgTAP][reorder-scope] |
| Records named by id | Alert rules, coverage windows, access requests, bank matches and client or sender references accept only records of the caller's organization; another organization's record answers as missing. Shared lookup values change for platform accounts only, and an organization reads the shared values and its own. Marketplace price suggestions need at least five offers from three suppliers. | [Tenant record pgTAP][tenant-record-scope] |
| Client and sender reads | Within one organization, a client reaches its own rows and those of its senders; a sender reaches its own. This covers geocodes, label jobs, versions and artifacts, label templates and the settings and binding logs. A settings lookup may name only the caller's own client or sender, or the parent client a sender inherits from. | [Client and sender read pgTAP][client-sender-read] |
| Driver approval and public client list | Approving a driver application never changes an existing account and refuses an email of another organization. The public client list shows only clients marked as public references. | [Driver approval pgTAP][driver-approval-scope] |
| Marketplace for drivers | A company's own driver reads marketplace records but cannot bid, answer an award, change the company's profile or create work packages. An independent driver, whose approved application placed them in their current organization, can. | [Marketplace driver pgTAP][marketplace-driver-rights] |
| Webhooks | Authenticated reads of inbox entries and sources follow organization scope. The inbox directory denies `anon` SELECT. Receiver intake authorizes the signed request before processing it. | [Operational RLS integration][ops-rls], [sensitive configuration reads][sensitive-rls], [inbox directory grants][inbox-view] and [receiver entry point][receiver-auth] |
| Labels | Authenticated row visibility follows the shipment's organization. The bundle test denies unrelated sender data. `authenticated` lacks EXECUTE on the renderer invocation helper and `service_role` has it. The renderer's dedicated role has the tested job operations. Client and sender users see and change only label designs of their own client or sender, and sample data needs `shipments.read` for a shipment in that scope. They can view shared label images but not upload or delete them. A reprint needs `labels.reprint` and a shipment in the caller's scope, and is recorded under the signed-in user. | [Operational RLS integration][ops-rls], [sender bundle scope][label-sender], [renderer role grants][renderer-scope] and [client file and label scope pgTAP][client-files] |
| Ending sessions | `revoke_session_v1` ends one or all sessions at once. People can end their own. Ending someone else's needs `users.manage` at tenant scope in the same organization, and only platform users can act on platform users. Suspending, deactivating or moving a user to another organization, or removing the user, also ends every session. The PostgREST request check then refuses access tokens of ended sessions with HTTP 401 and code `PT401`. Tokens sent directly to Storage or Realtime stay valid until they expire, at most one hour. Service tokens carry no session and are not affected. | [Session revoke pgTAP][session-revoke] |
| Forced password reset | `force_password_reset_v1` follows the same rules, accepts only active users, and allows one reset a minute and five an hour for each user. It ends all sessions. The `user-password-reset` Edge Function then emails the link to the address on the account, never to one the caller names. Only after the email is accepted does the old password stop working. `complete_password_reset_v1` records the outcome and is executable by `service_role` only. | [Password reset pgTAP][password-reset] and [Edge Function test][password-reset-edge] |
| Sensitive configuration and operational rows | `authenticated` cannot read `provider_auth_configs`. `service_role` can. Authenticated geocoding-attempt reads use organization scope. The direct-role test checks schema USAGE, grants and actual SQL execution for geocoding roles. Exact hosted caller reconciliation remains tracked by [#477](https://github.com/MasarX/masarx-platform/issues/477). | [Sensitive configuration reads][sensitive-rls] and [direct geocoding role access][geocoding-role] |
| Storage buckets | The [canonical bucket settings][supabase-config] declare private `labels`, `label-render-assets` and `fieldops-evidence`. The label catalog test checks private bucket flags and the service-role policy. The renderer scope test limits asset reads to label buckets and output writes to `labels`. FieldOps evidence registration and import artifact requests validate organization-owned object keys. Scoped public proof links bind the session and artifact and expire. The [tabular-imports migration][import-bucket] provisions a private bucket with a service-role policy. Signed-in users cannot write to `label-render-assets` directly; the label asset function does it after its checks. Tenant and platform users read the file records (`artifacts`) of their organization; clients, senders and drivers read only records of files they uploaded. | [Client file and label scope pgTAP][client-files], [label bucket catalog][storage-policies], [renderer bucket policies][renderer-storage], [organization object keys][storage-keys] and [tracking proof sessions][tracking-proof]. These assertions cover catalog, policy and key checks. Live bucket access by role remains part of hosted verification. |

The RLS integration fixtures apply transactional grants where needed to exercise row policies. The grants roll back with the fixtures. The [direct grants test][direct-grants] checks deployed ACLs separately in a migrated database.

## Edge Function auth modes

The [Edge Function registry][edge-registry] lists every function's `auth_mode`, deployment status and environment restrictions. Gateway JWT verification and the handler's own authorization apply at different points in the request.

| Gateway mode | Boundary and caller | Repository evidence |
| --- | --- | --- |
| `supabase_jwt` | The Supabase gateway verifies a JWT. The handler still checks the caller and requested operation. Examples include `api-caller`, `label-renderer`, `metrics-echo-test` and `integration-plugin-studio`. | [Registry and deploy partition][edge-registry-test], [renderer bearer and claims checks][renderer-auth] and [DEV inventory probe tests][edge-probe] |
| `public_no_jwt` | The gateway skips JWT verification. Each protected handler authorizes its caller, for example the signed `webhook-receiver` request or the scoped `public-shipment-tracking` session. The registry records environment restrictions such as DEV-only `outbound-probe-ack`. | [Registry and deploy partition][edge-registry-test], [receiver entry point][receiver-auth], [tracking proof sessions][tracking-proof] and [DEV inventory probe tests][edge-probe] |

The registry and probe cover gateway mode and inventory. Individual handler assertions establish the specific allow and deny cases named in the matrix. In particular, the probe is a read-only startup check.

## Function execution in `public` and `api`

| Boundary | Allowed and denied on the server | Repository evidence |
| --- | --- | --- |
| `SECURITY DEFINER` effective EXECUTE ACL | The catalog reconciles exact-signature grants to `anon` and `authenticated`, including effective access through inheritance or PUBLIC. It detects unlisted grants and stale allowlist roles. Extension members and procedures are outside this guard. | [Definer allowlist pgTAP][definer-acl] and [allowlist scope and limits][definer-guide] |
| Application-owned function PUBLIC EXECUTE | The separate catalog assertion checks for zero PUBLIC EXECUTE grants in `public` and `api` and includes SECURITY INVOKER functions and implicit ACLs. Its rollback-only fixture verifies detection of the default grant and acceptance after an exact-signature revoke. | [PUBLIC EXECUTE pgTAP][public-execute] |

[Issue #206](https://github.com/MasarX/masarx-platform/issues/206) tracks the exact-candidate hosted replay, verified callers and critical review. The catalog assertions establish the intended ACL check, with the remaining caller evidence tracked in that issue.

## Public-repository hygiene

Keep real personal and customer data, private identifiers, credentials and production payloads in approved storage. Tests use generated identities and records in disposable environments. Generate credential-shaped fixtures at runtime and keep environment files and real values out of Git. See the [data handling policy][data-safety], [test guide][test-guide], and [security guide][delivery].

The **Append-only migrations** job in [public CI][public-ci] verifies append-only migrations, install-script policy, and dependency reviews on pull requests.

[capabilities]: ../../supabase/tests/pgtap/0zc_access_control_capabilities.sql
[data-safety]: ../guides/DATA_SAFETY.md
[definer-acl]: ../../supabase/tests/pgtap/045a_definer_execute_allowlist.sql
[definer-guide]: ../../supabase/tests/pgtap/definer-execute-allowlist.md
[delivery]: ../../DELIVERY.md#security
[direct-grants]: ../../supabase/tests/pgtap/0zc_direct_query_contract_grants.sql
[edge-probe]: ../../tests/unit/qa/verify-dev-edge-startup.test.js
[edge-registry]: ../../config/edge/functions.json
[edge-registry-test]: ../../tests/unit/edge/functions-registry.test.js
[client-files]: ../../supabase/tests/pgtap/0zz_client_scope_files_and_labels_v1.sql
[fieldops-role]: ../../supabase/tests/pgtap/0zz_fieldops_active_role_check_845.sql
[fieldops-write]: ../../supabase/tests/pgtap/0zz_fieldops_write_access_rules_v1.sql
[geocoding-role]: ../../supabase/tests/pgtap/044a_geocoding_direct_role_access.sql
[graphql]: ../../tests/integration/security/graphql-api-boundary.test.js
[home-figures]: ../../supabase/tests/pgtap/0zz_dashboard_period_figures_v1.sql
[tenant-admin-functions]: ../../tests/unit/edge/tenant-admin-lifecycle-functions.test.js
[tenant-admin-lifecycle]: ../../supabase/tests/pgtap/zzw84_tenant_admin_lifecycle_v1.sql
[workflow-config-scope]: ../../supabase/tests/pgtap/0zz_workflow_config_tenant_scope_v1.sql
[reorder-scope]: ../../supabase/tests/pgtap/0zz_reorder_scope_v1.sql
[tenant-record-scope]: ../../supabase/tests/pgtap/0zz_tenant_record_write_scope_v1.sql
[client-sender-read]: ../../supabase/tests/pgtap/0zz_client_sender_read_scope_v1.sql
[driver-approval-scope]: ../../supabase/tests/pgtap/0zz_driver_approval_and_public_clients_scope_v1.sql
[marketplace-driver-rights]: ../../supabase/tests/pgtap/0zz_marketplace_driver_rights_v1.sql
[tenant-invite]: ../../supabase/tests/pgtap/0zz_tenant_user_invite_v1.sql
[support-contacts]: ../../supabase/tests/pgtap/0zz_portal_support_contacts_v1.sql
[workflow-events]: ../../supabase/tests/pgtap/0zz_workflow_start_events_read_v1.sql
[run-scope]: ../../supabase/tests/pgtap/0zz_workflow_run_client_scope_v1.sql
[run-writes]: ../../supabase/tests/pgtap/0zz_workflow_run_cancel_and_trigger_scope_v1.sql
[template-scope]: ../../supabase/tests/pgtap/0zz_b4_workflow_template_scope_hierarchy_v1.sql
[intake-template]: ../../supabase/tests/pgtap/0zz_workflow_template_intake_scope_v1.sql
[credential-owner]: ../../supabase/tests/pgtap/0zz_provider_auth_config_upsert_scope.sql
[outbound-credential]: ../../supabase/tests/pgtap/0zz_outbound_credential_scope_v1.sql
[import-bucket]: ../../supabase/migrations/202603091150_tabular_import_runtime_tables_v1.sql
[inbox-view]: ../../supabase/tests/pgtap/zzw27_v_webhook_inbox_directory.sql
[label-sender]: ../../tests/integration/label/label-renderer-bundle-sender-scope.test.js
[manual-resolve]: ../../supabase/tests/pgtap/0zd_manual_review_resolve_capability.sql
[manual-rls]: ../../tests/integration/rls-manual-review.test.js
[ops-rls]: ../../tests/integration/security/rls-coverage.test.js
[password-reset]: ../../supabase/tests/pgtap/zzw83_force_password_reset_v1.sql
[password-reset-edge]: ../../tests/unit/edge/user-password-reset.test.js
[pickup-reschedule]: ../../supabase/tests/pgtap/0zz_pickup_request_reschedule_v1.sql
[portal-create]: ../../supabase/tests/pgtap/0zz_portal_sender_shipment_create_v1.sql
[portal-import]: ../../supabase/tests/pgtap/0zz_portal_shipment_import_permission.sql
[postgrest]: ../../tests/integration/security/api-schema-boundary.test.js
[public-ci]: ../../.github/workflows/public-ci.yml
[public-execute]: ../../supabase/tests/pgtap/045b_public_function_execute.sql
[receiver-auth]: ../../tests/unit/edge/webhook-receiver-handler.test.js
[renderer-auth]: ../../tests/unit/edge/label-renderer-auth.test.js
[renderer-scope]: ../../supabase/tests/pgtap/0zz_label_renderer_scope.sql
[renderer-storage]: ../../tests/unit/edge/label-renderer-storage-scope.test.js
[scope-matrix]: ../../supabase/tests/pgtap/0zb_rls_access_scope_matrix.sql
[tenant-lifecycle]: ../../supabase/tests/pgtap/0zz_tenant_lifecycle_and_support_access_v1.sql
[paused-work]: ../../supabase/tests/pgtap/0zz_paused_organization_work_v1.sql
[sender-change-request]: ../../supabase/tests/pgtap/0zz_shipment_change_request_sender_v1.sql
[sensitive-rls]: ../../tests/integration/rls-sensitive-configs.test.js
[session-revoke]: ../../supabase/tests/pgtap/zzb6_revoke_session_v1.sql
[shipment-acl]: ../../supabase/tests/pgtap/rls_shipments.sql
[shipment-recipient]: ../../supabase/tests/pgtap/0zz_shipment_set_recipient_v1.sql
[shipment-rls]: ../../tests/integration/rls-policies.test.js
[storage-keys]: ../../supabase/tests/pgtap/0zz_canonical_storage_keys_v1.sql
[storage-policies]: ../../supabase/tests/pgtap/014_storage_policies.sql
[supabase-config]: ../../supabase/config.toml
[test-guide]: ../guides/TESTING_GUIDE.md
[tracking-proof]: ../../tests/unit/edge/public-shipment-tracking-proof.test.js
