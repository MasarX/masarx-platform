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
| Shipment file import, Portal roles | `shipments.create` also accepts a file of shipments. Client and sender come from the session. Columns for status, tracking number, owner and record ids are ignored, and rows only add shipments. A caller reaches only the runs it prepared; another person's run, saved tenant mappings and every other import resource are denied. | [Portal import pgTAP][portal-import] |
| Client team, Portal | `client_admin` holds `client_team.manage`. It lists, invites, changes the role of, and turns off people of the caller's own client. Roles are limited to `client_admin` and `sender_user`. Staff, another client, another tenant, the caller's own account and `anon` are refused. A person turned off by an operator can only be turned on by an operator. | [Client team pgTAP][client-team] |
| Status updates to a client | `client_admin` holds `client_updates.manage` for the caller's own client: address, statuses, signing key, test, deliveries and retry. Operators read them with `clients.read` and use the key, test and retry with `clients.write`. Deliveries show no address, header, body or raw error. The signing key is shown once and kept in the vault; only the sender worker reads it. | [Client updates pgTAP][client-updates] |
| Own account and notices | `my_account_v1` and `my_account_update_v1` read and write the caller's own name, phone, language and notice choices. The choice is checked again when a message is sent. The preferences table has no direct grants. | [Own account pgTAP][my-account] |
| Sender scope | The signed-in sender sees its shipments and their linked recipients, origin and destination addresses and shipment actions. The fixture excludes another sender's linked rows. | [Scope matrix pgTAP][scope-matrix] and [shipment RLS integration][shipment-rls] |
| Shipment recipient | `shipment_set_recipient_v1` needs `shipments.write` and the caller's shipment scope, plus `recipients.write` to create a recipient. It refuses `anon`, recipients of another tenant or client, recipients a sender cannot see, and shipments locked for amendment. | [Shipment recipient pgTAP][shipment-recipient] |
| Pickup window | `pickup_request_reschedule_v1` needs `shipments.write` in the tenant of the request, as creating a pickup request does. A failed request opens again and its open rescheduling task is completed. It refuses `anon`, client and sender users, another tenant, requests that are no longer open, and requests in a wave that has started. | [Pickup reschedule pgTAP][pickup-reschedule] |
| Home figures | `ui_dashboard_period_figures_v1` counts one tenant's records over a period. It needs a tenant or platform user, and leaves out shipments without `shipments.read`, exceptions without `tasks.read` and runs the caller cannot list. It refuses `anon`, client and sender users and another tenant. | [Home figures pgTAP][home-figures] |
| Background work reads | A tenant reads its own work: messages with `shipments.read`, events with `webhooks.read`, stopped labels with `labels.read`, refused driver app actions with `routes.write` and queue counts with `observability.read`. Clients see only messages, events and labels of their own shipments, and senders the same where they hold the capability. Refused actions and counts refuse client and sender users. Contacts are masked, and no list returns a message text or event content. Only platform users see scheduled jobs. `anon` is refused. | [Background work pgTAP][background-work] |
| Background work retries | Sending a message again needs `comms.write`, retrying an event `webhooks.write`, cancelling or retrying a request `requests.write` and retrying a label `labels.reprint`, each in the caller's scope. Requests need a tenant or platform user. Repeating a call changes nothing, and three tries by hand are the limit. Settings, access and session requests cannot be cancelled. A record of another tenant, client or sender gets the not-found answer. | [Background work pgTAP][background-work] |
| Events that start workflows | `ui_list_workflow_events_v1` lists the events and whether each can be changed. It runs with the caller's own access and refuses `anon`. | [Workflow events pgTAP][workflow-events] |
| Saved list views | A signed-in person saves, renames, deletes and picks a default among their own views. Sharing needs `settings.request` and reaches people with the same tenant, client or sender scope only. A person with that capability can also stop the sharing of somebody else's view. Nobody edits or deletes another person's view. It refuses `anon` and never shows a view of another tenant, client or sender. | [Saved views pgTAP][saved-views] |
| FieldOps writes | Rescheduling a stop needs the run's assigned driver with `tasks.read` and `tasks.complete`, or `routes.write` with both. A damage hold needs the assigned driver with `tasks.complete`, or `hold.write`, and a parcel of the tenant. A hold decision needs `hold.write`. The hold queue needs `hold.read` or `hold.write`; without them a user sees only the holds they reported. An incident may only name a stop of the tenant. Client and sender users are refused. | [FieldOps write access pgTAP][fieldops-write] |
| Tasks added by hand | `create_manual_task_v1`, `ui_get_manual_task_options_v1` and the browser entry of `unassign_task_v1` need `tasks.write` in the caller's own tenant. Only task types the task type catalog marks `manual_create` are allowed, with no linked record, client or sender, and an assignee must belong to the tenant. `create_task_v1` stays out of the browser schema. They refuse `anon`, drivers, client and sender users and another tenant. | [Manual task pgTAP][manual-tasks] |
| Stop handover requests | `ui_route_stop_handover_requests_v1` returns the open requests of one run: stop, tracking number, who asks, target driver, reason and time. It needs `routes.write` in the tenant of the run, or platform scope. It refuses `anon`, drivers, client and sender users and another tenant. | [Handover request pgTAP][stop-handover] |
| Driver withdrawals | A driver's request becomes a finance task. `ui_list_driver_withdrawals_v1` needs `finance.read`. `decide_driver_withdrawal_v1` and `adjust_driver_wallet_v1` need `finance.write` and refuse the caller's own request or wallet. A request can be marked paid only after approval, and the general task functions cannot close it. They refuse `anon`, drivers, client and sender users and another tenant. | [Driver withdrawal pgTAP][driver-withdrawals] |
| Driver papers | `ui_list_driver_kyc_v1` needs `fleet.read` and returns no file path. `ui_get_driver_kyc_file_v1` and `review_driver_kyc_v1` need `fleet.write`; nobody reviews their own papers. `ui-resource-download` calls the file function as the caller before it signs a short-lived link. They refuse `anon`, drivers, client and sender users and another tenant. The driver reads the outcome through the existing onboarding readback. | [Driver paper review pgTAP][driver-papers] |

## Operational data and privileged callers

| Boundary | Allowed and denied on the server | Repository evidence |
| --- | --- | --- |
| Manual review | An authenticated tenant sees its own `manual_review_tasks`. The scope test also checks client, sender and platform fixture rows. Resolving a task requires `manual_review.resolve`. The RPC rejects the tested client and allows the tested operations user. | [Tenant isolation][manual-rls], [scope matrix pgTAP][scope-matrix] and [resolve capability][manual-resolve] |
| Customer change requests | `sender_user` and `client_admin` hold `customer_shipment_changes.request`. A sender can ask for a new date, a new address, a cancellation or a return of its own shipments, and a client for every shipment of that client. Another sender, client or tenant gets the same not-found answer. Tenant and platform callers, and `anon`, are denied. A cancellation or return needs a reason and an allowed shipment status, and `shipment_operation_policy` can turn each one off. A tenant operator with `manual_review.resolve` decides; approving a cancellation or return also needs `shipments.write`. The requester cannot decide, and asking never writes the shipment. The read omits the recipient's input and review reason, and a sender does not see why its client asked. The recipient tracking page does not show a cancellation or return. | [Sender change request pgTAP][sender-change-request] and [cancel and return pgTAP][change-cancel-return] |
| Support cases, Portal roles | `sender_user` and `client_admin` hold `support.read` and `support.write`. A client reads and answers cases of its own client, a sender only its own. Internal messages are hidden. A new case keeps no metadata, priority or deadline from the caller, and a message is always inbound without a file. Assigning, tagging, resolving, reopening and escalating stay with staff. | [Portal support pgTAP][portal-support] and [case scope pgTAP][support-case-scope] |
| Cash and payout statements, Portal roles | `sender_user` and `client_admin` hold `client_statements.read`. The `client_cash_list_v1`, `client_statements_list_v1` and `client_statement_get_v1` reads take the client or sender from the session. They return collected cash with corrections, and approved or posted client statements. They omit drivers, branches, cash custody moves and other clients' shipments. `finance_events` and `settlement_batches` stay closed to both roles. | [Portal money pgTAP][portal-money] |
| Invoices to clients, Portal roles | `sender_user` and `client_admin` hold `client_invoices.read`. A client reads invoices issued to it, a sender those that name it. Drafts are hidden in the reads and in the `billing_invoices` row policy. | [Portal money pgTAP][portal-money] |
| Pickup requests, Portal roles | `sender_user` and `client_admin` hold `pickups.request`. `portal_pickup_request_v1` and `portal_pickup_reschedule_v1` take the client or sender from the session and accept own pickups only. The `portal` section of `pickup_policy` sets whether each is allowed, the notice and how far ahead. The staff functions still refuse both roles. | [Portal pickup pgTAP][portal-pickup] |
| Workflows | Organization accounts see their organization's workflow runs. Client and sender accounts see only runs that name their own client or sender, and none started by another run. They can close only runs they see. A run trigger fires only for runs of its own organization, client or sender. The RLS test denies the second organization's runs. Separate capability checks cover workflow writes. | [Run scope pgTAP][run-scope], [close and trigger scope pgTAP][run-writes], [Operational RLS integration][ops-rls] and [capability policies][capabilities] |
| Automation library | `ops_admin` holds read, publish, install, upgrade and connection management for its own organization. It cannot decide a review: `automation_marketplace.review` stays with the reviewer role on the platform. Private listings of another organization stay hidden and cannot be published. | [Capability holders pgTAP][capability-holders] |
| Messages to recipients | `enqueue_comms_attempt_v1` needs `comms.write`, held by `ops_admin`, and a shipment of the caller's organization. The organization must first allow messages sent by staff. Other roles and `anon` are denied. | [Capability holders pgTAP][capability-holders] |
| Partner marketplace pages | `ops_admin` and `account_manager` hold `marketplace.read`, which opens the pages. Each list and action still checks its own capability. | [Capability holders pgTAP][capability-holders] |
| Wrong-basket parcels and token changes | The wrong-basket lists carry the tracking number only for shipments the caller may read. The token change list returns webhook token events only; a filter cannot bring other events back. | [Console reads pgTAP][console-reads] |
| Menus | Each stored Console and Portal menu item names a capability some role holds. The menu grants no access. | [Menu pgTAP][console-menu] |
| Marketplace awards and contracts | Only the company that made an award can take it back, and only before the partner answers. Either company named on a running contract can end it with a reason, or ask for a new price; only the other company can approve or reject that request, and only the asking company can withdraw it. These calls need `marketplace_awards.write` or `marketplace_contracts.write` in the caller's own organization, taken from the session. `anon` and companies outside the contract are refused. Asking to join never changes an existing partner profile: suspended and rejected partners are refused. | [Contract lifecycle pgTAP][marketplace-lifecycle] and [two company journey pgTAP][marketplace-journey] |
| Webhooks | Authenticated reads of inbox entries and sources follow organization scope. The inbox directory denies `anon` SELECT. Receiver intake authorizes the signed request before processing it. | [Operational RLS integration][ops-rls], [sensitive configuration reads][sensitive-rls], [inbox directory grants][inbox-view] and [receiver entry point][receiver-auth] |
| Labels | Authenticated row visibility follows the shipment's organization. The bundle test denies unrelated sender data. `authenticated` lacks EXECUTE on the renderer invocation helper and `service_role` has it. The renderer's dedicated role has the tested job operations. | [Operational RLS integration][ops-rls], [sender bundle scope][label-sender] and [renderer role grants][renderer-scope] |
| Sensitive configuration and operational rows | `authenticated` cannot read `provider_auth_configs`. `service_role` can. Authenticated geocoding-attempt reads use organization scope. The direct-role test checks schema USAGE, grants and actual SQL execution for geocoding roles. Exact hosted caller reconciliation remains tracked by [#477](https://github.com/MasarX/masarx-platform/issues/477). | [Sensitive configuration reads][sensitive-rls] and [direct geocoding role access][geocoding-role] |
| Storage buckets | The [canonical bucket settings][supabase-config] declare private `labels`, `label-render-assets` and `fieldops-evidence`. The label catalog test checks private bucket flags and the service-role policy. The renderer scope test limits asset reads to label buckets and output writes to `labels`. FieldOps evidence registration and import artifact requests validate organization-owned object keys. Scoped public proof links bind the session and artifact and expire. The [tabular-imports migration][import-bucket] provisions a private bucket with a service-role policy. | [Label bucket catalog][storage-policies], [renderer bucket policies][renderer-storage], [organization object keys][storage-keys] and [tracking proof sessions][tracking-proof]. These assertions cover catalog, policy and key checks. Live bucket access by role remains part of hosted verification. |
| Token change requests | `ui_request_token_rotation_v1` needs `token_rotation.request`, `ui_review_token_rotation_v1` needs `token_rotation.approve` and refuses the person who asked, `ui_token_rotation_requests_v1` needs `token_rotation.read`, and `ui_complete_token_rotation_v1` needs `webhooks.write` after the token changed. Each works in the caller's own organization. `anon`, client and sender users and other tenants are refused. No token is stored or returned. | [Token request pgTAP][token-requests] |
| Removing a settings value | `remove_settings_override_v1` needs the capability that a change to that category needs, in the same scope. Categories with side effects wait for a second person's approval. The platform default cannot be removed. It refuses `anon`, another client and another tenant. | [Override removal pgTAP][override-removal] |
| Saving a webhook source | A save keeps the reply, request ID and create workflow of the source. `webhook_source_keep_policy_v1` runs only inside the functions that already build the policy. | [Source save pgTAP][source-keeps] |

The RLS integration fixtures apply transactional grants where needed to exercise row policies. The grants roll back with the fixtures. The [direct grants test][direct-grants] checks deployed ACLs separately in a migrated database.

## Edge Function auth modes

The [Edge Function registry][edge-registry] lists every function's `auth_mode`, deployment status and environment restrictions. Gateway JWT verification and the handler's own authorization apply at different points in the request.

| Gateway mode | Boundary and caller | Repository evidence |
| --- | --- | --- |
| `supabase_jwt` | The Supabase gateway verifies a JWT. The handler still checks the caller and requested operation. Examples include `api-caller`, `label-renderer`, `metrics-echo-test`, `integration-connection-oauth` and `integration-plugin-studio`. | [Registry and deploy partition][edge-registry-test], [renderer bearer and claims checks][renderer-auth] and [DEV inventory probe tests][edge-probe] |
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

[background-work]: ../../supabase/tests/pgtap/0zz_console_background_work_v1.sql
[capabilities]: ../../supabase/tests/pgtap/0zc_access_control_capabilities.sql
[change-cancel-return]: ../../supabase/tests/pgtap/0zz_shipment_change_request_cancel_return_v1.sql
[capability-holders]: ../../supabase/tests/pgtap/0zz_console_capability_holders_v1.sql
[console-menu]: ../../supabase/tests/pgtap/0zz_console_menu_reachability_v1.sql
[console-reads]: ../../supabase/tests/pgtap/0zz_console_registry_reads_v2.sql
[data-safety]: ../guides/DATA_SAFETY.md
[definer-acl]: ../../supabase/tests/pgtap/045a_definer_execute_allowlist.sql
[definer-guide]: ../../supabase/tests/pgtap/definer-execute-allowlist.md
[delivery]: ../../DELIVERY.md#security
[direct-grants]: ../../supabase/tests/pgtap/0zc_direct_query_contract_grants.sql
[driver-papers]: ../../supabase/tests/pgtap/0zz_driver_kyc_review_v1.sql
[stop-handover]: ../../supabase/tests/pgtap/0zz_fieldops_mobile_v2_reassign_dispatch_bridge.sql
[driver-withdrawals]: ../../supabase/tests/pgtap/0zz_driver_wallet_withdrawals_v1.sql
[edge-probe]: ../../tests/unit/qa/verify-dev-edge-startup.test.js
[edge-registry-test]: ../../tests/unit/edge/functions-registry.test.js
[edge-registry]: ../../config/edge/functions.json
[fieldops-role]: ../../supabase/tests/pgtap/0zz_fieldops_active_role_check_845.sql
[fieldops-write]: ../../supabase/tests/pgtap/0zz_fieldops_write_access_rules_v1.sql
[geocoding-role]: ../../supabase/tests/pgtap/044a_geocoding_direct_role_access.sql
[graphql]: ../../tests/integration/security/graphql-api-boundary.test.js
[home-figures]: ../../supabase/tests/pgtap/0zz_dashboard_period_figures_v1.sql
[portal-money]: ../../supabase/tests/pgtap/0zz_portal_client_money_v1.sql
[portal-pickup]: ../../supabase/tests/pgtap/0zz_portal_pickup_requests_v1.sql
[portal-support]: ../../supabase/tests/pgtap/0zz_portal_client_support_v1.sql
[support-case-scope]: ../../supabase/tests/pgtap/0zz_support_case_create_scope_by_role_v1.sql
[workflow-events]: ../../supabase/tests/pgtap/0zz_workflow_start_events_read_v1.sql
[run-scope]: ../../supabase/tests/pgtap/0zz_workflow_run_client_scope_v1.sql
[run-writes]: ../../supabase/tests/pgtap/0zz_workflow_run_cancel_and_trigger_scope_v1.sql
[import-bucket]: ../../supabase/migrations/202603091150_tabular_import_runtime_tables_v1.sql
[inbox-view]: ../../supabase/tests/pgtap/zzw27_v_webhook_inbox_directory.sql
[label-sender]: ../../tests/integration/label/label-renderer-bundle-sender-scope.test.js
[manual-resolve]: ../../supabase/tests/pgtap/0zd_manual_review_resolve_capability.sql
[manual-rls]: ../../tests/integration/rls-manual-review.test.js
[manual-tasks]: ../../supabase/tests/pgtap/0zz_console_manual_tasks_v1.sql
[ops-rls]: ../../tests/integration/security/rls-coverage.test.js
[override-removal]: ../../supabase/tests/pgtap/0zz_settings_override_removal_v1.sql
[pickup-reschedule]: ../../supabase/tests/pgtap/0zz_pickup_request_reschedule_v1.sql
[portal-create]: ../../supabase/tests/pgtap/0zz_portal_sender_shipment_create_v1.sql
[client-team]: ../../supabase/tests/pgtap/0zz_client_team_v1.sql
[client-updates]: ../../supabase/tests/pgtap/0zz_client_updates_self_service_v1.sql
[my-account]: ../../supabase/tests/pgtap/0zz_my_account_v1.sql
[portal-import]: ../../supabase/tests/pgtap/0zz_portal_shipment_import_permission.sql
[marketplace-journey]: ../../supabase/tests/pgtap/0zz_marketplace_two_company_journey_v1.sql
[marketplace-lifecycle]: ../../supabase/tests/pgtap/0zz_marketplace_contract_lifecycle_v1.sql
[postgrest]: ../../tests/integration/security/api-schema-boundary.test.js
[public-ci]: ../../.github/workflows/public-ci.yml
[public-execute]: ../../supabase/tests/pgtap/045b_public_function_execute.sql
[receiver-auth]: ../../tests/unit/edge/webhook-receiver-handler.test.js
[renderer-auth]: ../../tests/unit/edge/label-renderer-auth.test.js
[renderer-scope]: ../../supabase/tests/pgtap/0zz_label_renderer_scope.sql
[renderer-storage]: ../../tests/unit/edge/label-renderer-storage-scope.test.js
[run-scope]: ../../supabase/tests/pgtap/0zz_workflow_run_client_scope_v1.sql
[run-writes]: ../../supabase/tests/pgtap/0zz_workflow_run_cancel_and_trigger_scope_v1.sql
[saved-views]: ../../supabase/tests/pgtap/0zz_saved_list_views_v1.sql
[scope-matrix]: ../../supabase/tests/pgtap/0zb_rls_access_scope_matrix.sql
[sender-change-request]: ../../supabase/tests/pgtap/0zz_shipment_change_request_sender_v1.sql
[sensitive-rls]: ../../tests/integration/rls-sensitive-configs.test.js
[shipment-acl]: ../../supabase/tests/pgtap/rls_shipments.sql
[shipment-recipient]: ../../supabase/tests/pgtap/0zz_shipment_set_recipient_v1.sql
[shipment-rls]: ../../tests/integration/rls-policies.test.js
[source-keeps]: ../../supabase/tests/pgtap/0zz_webhook_source_keeps_request_handling_v1.sql
[storage-keys]: ../../supabase/tests/pgtap/0zz_canonical_storage_keys_v1.sql
[storage-policies]: ../../supabase/tests/pgtap/014_storage_policies.sql
[supabase-config]: ../../supabase/config.toml
[test-guide]: ../guides/TESTING_GUIDE.md
[token-requests]: ../../supabase/tests/pgtap/0zz_token_rotation_requests_v1.sql
[tracking-proof]: ../../tests/unit/edge/public-shipment-tracking-proof.test.js
[workflow-events]: ../../supabase/tests/pgtap/0zz_workflow_start_events_read_v1.sql
