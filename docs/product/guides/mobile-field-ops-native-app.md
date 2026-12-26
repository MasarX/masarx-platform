# Mobile Field Ops Native App (SSOT-first, Policy-driven)

## Goals (must match core objectives)
- SIMPLE: thin client; server owns decisions; minimal bespoke logic.
- SCALABLE: offline outbox + idempotent RPCs; telemetry ledgers partitioned; no chatty APIs.
- DYNAMIC: UI, roles, modules, actions, and requirements resolved via settings ladder + registries.
- ZERO REDUNDANCY / ZERO HARD CODING: write shared behavior once in reusable packages; no tenant/client/sender conditionals in the app.
- SSOT: every action becomes a ledger row (`task_events`, `scan_events`, `location_pings`, `ops_session_events`) and decisions are logged (`decision_log`, `settings_resolution_log`).

## What the mobile app is (and is not)
- The app is a **task execution client**: it renders allowed work, captures evidence, and appends events.
- The app is not a "business rules engine": it must not duplicate SLA logic, routing logic, scan/POD rules, or role matrices in code.

## Reuse Strategy (write-once)
- Keep the mobile app as a thin shell under `apps/fieldops`.
- Put reusable logic in workspace packages (shared by web + mobile) instead of copying files:
  - `@masarx/config`: config parsing/normalization; add helpers so RN can supply env from Expo config without duplicating logic.
  - `@masarx/auth`: shared Supabase client creation; add a mobile entrypoint that uses secure storage on device.
  - `@masarx/api`: shared RPC wrappers + types; design so the Supabase client can be injected (web/mobile share the same API surface).
  - `@masarx/mobile-core`: outbox/sync/idempotency + SQLite storage primitives. Keep business rules out of this package.
- Reuse server-side SSOT + policies (don't re-implement):
  - Telemetry + ingest policies: `mobile_ingest_policy`, `location_tracking_policy`, `scan_policy`, `pod_policy`, `mobile_push_policy`, `mobile_attestation_policy`.
  - Idempotent RPCs: `register_user_device_v1`, `record_location_ping_v1`, `record_scan_event_v1`, `record_scan_events_batch_v1`, `open_ops_session_v1`, `transition_ops_session_v1`, `transition_task_v1`.
  - Mobile/PostgREST clients pinned to `db.schema=api` must call the `api.*` wrappers for browser-safe schema access. Batch 3 explicitly requires `api.record_scan_events_batch_v1` and `api.transition_task_v1`, while `public.*` remains the canonical implementation layer.
  - UI telemetry: `ui_event_log` via `ui_log_events_v1` (enforces active account/org scope, a matching JWT `organization_id` claim when one is present, app-bound RBAC/policy authorization across `mobile`/`fieldops`, `console`/`console-v2`, and `portal`, bounded batches up to 200 events, and event `scopeType`/`scopeId` containment).

## Row-driven UI model (mobile = config)
- Navigation/modules come from `ui_navigation` with `apps.mobile` (ladder-resolved) and are filtered by capabilities/access policy server-side.
- FieldOps V2 reads map, scan, proof-of-delivery, loader, incident, pickup, damage severity and delivery slot policies through dedicated authenticated RPCs. The server rejects requests for another tenant. The shared settings resolver requires the service role.
- Screen behavior comes from registries + schemas:
  - `ui_read_registry` (resources/columns/filters/related)
  - `ui_command_registry` (actions, selection rules, execution type)
  - `ui_tracking_registry` (copy + labels for tracking and search)
- Mobile-only UX rules must be settings rows (not constants):
  - `mobile_visibility_policy`, `mobile_diagnostics_policy`, `mobile_push_policy`, `driver_safety_policy`, `ux_safety_policy`, `device_policy`, `navigation_policy`, `map_policy`, `communication_policy`, `address_policy` (as needed).
  - `location_tracking_policy` drives background behavior (`background_enabled`, `request_background_permission`, `foreground_accuracy`, `background_accuracy`, interval controls, and Android notification text).
  - Category-specific resolver wrappers are canonical read paths (`resolve_mobile_visibility_policy`, `resolve_mobile_diagnostics_policy`, `resolve_device_policy`, `resolve_navigation_policy`, `resolve_map_policy`, `resolve_communication_policy`, `resolve_address_policy`, `resolve_driver_safety_policy`, `resolve_ux_safety_policy`).

Native tool routes (mobile `href`)
- The Field Ops app supports `ui_navigation.apps.mobile` items that target native-only modules via `href`:
  - `/mobile/outbox` (queued/failed writes; retry/clear flows)
  - `/mobile/scan` (manual + camera barcode capture -> `record_scan_event_v1`)
    - Scan input mode is policy/platform-driven (`camera`/`scanner`) with persisted user preference and safe fallback per platform.
    - In scanner mode, configure a keyboard wedge with Enter as its suffix. In the loader, focus the barcode field once. Enter adds one label and keeps focus for the next. Submit the batch separately. Stop and pickup sheets ignore scans while recording or closing.
    - Android scanner broadcasts are unsupported. A wedge entry identifies the input mode only. It provides no proof of the sending app. [Zebra Intent Output](https://techdocs.zebra.com/datawedge/latest/guide/output/intent/) checks the recipient signature. To authenticate a broadcaster, Android 14+ must expose the [original package and UID](https://developer.android.com/reference/android/content/BroadcastReceiver#getSentFromPackage()) and the package must match a trusted [signing certificate](https://developer.android.com/reference/android/content/pm/PackageManager#hasSigningCertificate(java.lang.String,%20byte%5B%5D,%20int)). [Identity sharing](https://developer.android.com/reference/android/app/BroadcastOptions#setShareIdentityEnabled(boolean)) defaults to off. Intent extras cannot establish identity.
    - The stop parcel API uses `api.record_scan_event_v1` with `scan_type: stop_parcel`, an assigned `route_stop_id`, the parcel barcode and an idempotency key. The server derives the route branch from the stop and uses it to resolve policy.
    - Onboarding creates a client-scope `scan_policy` row that takes precedence over the tenant row. A tenant-only opt-in has no effect for onboarded clients.
    - To opt in, save a v3 `scan_policy` row at client scope or a narrower matching scope. Include `stop_parcel` in `accepted_scan_types`, set `manual_entry.enabled` to `true` and list active codes from the `stop_scan_manual_entry_reason` lookup in `manual_entry.reason_codes`. The resolved policy returns the configured choices and retains its camera and scanner list for earlier app versions. Drivers with `tasks.complete` can read the labels through `api.list_lookup_values_v1` with `p_category: stop_scan_manual_entry_reason`. Use the returned labels for the codes allowed by the resolved policy.
    - Manual requests use `metadata.scan_input_mode: manual_entry` and `metadata.scan_reason_code`, with optional text in `metadata.scan_reason_note`. The scan ledger records the reason with the resolved policy version, actor and timestamps.
    - After a confirmed write, refetch `api.resolve_fieldops_stop_detail_v1` and render the matching parcel's `status`. A parcel scan leaves proof-of-delivery state to the proof workflow.
    - In FieldOps V2, the delivery stop and pickup scan buttons stay disabled while scan settings are unavailable. Retry reloads the settings. Offline, use the policy already cached for the current context, or reconnect and select Retry. Retry stays available offline, and each offline attempt announces that it failed until the connection changes.
    - When the loaded policy allows no parcel scan mode, the delivery stop's scan button opens proof capture. Pickup scanning remains disabled.
    - While driving lock is active, scan capture/submit is blocked and the UI remains explicit about lock state.
    - Warehouse checkpoint scans are sequence-enforced and append-only: `warehouse_checkpoint` capture must follow the resolved checkpoint order, bulk manifest/container capture must fan out through `api.record_scan_events_batch_v1`, and corrections must append a new supervised scan row instead of mutating the original event.
  - `/mobile/location` (one-shot capture -> `record_location_ping_v1`)
- FieldOps V2 Tasks uses `resolve_fieldops_tasks_v2`. Assigned driver and rider stop rows can carry `meta.window_end_at` alongside the window start in `eta_iso`, plus `meta.district`, `meta.street` and the recipient display name in `meta.customer_name`. The address comes from the pickup origin or delivery destination, as in stop detail.
- `/mobile/route` (route surface backed by task read models plus the assigned route manifest contract: driver-visible `routes`, `route_stops`, and `api.ui_route_run_execution_manifest_v1` stay scoped to the assigned route run and ordered stop list)
    - Orders map mode builds a clustered scatter surface from route coordinates using `map_policy.clustering` controls (enabled, grid size, min cluster size); no hardcoded tenant rules.
    - Route detail extensions are policy-driven: address fields from `address_policy`, contact channels/templates from `communication_policy`, navigation links from `navigation_policy`, and task-context customer/support snapshots from `route_stop_task_contact_metadata_v1`; support contacts stay row-driven through `communication_policy.support_contacts`.
    - Warehouse operators can read the execution manifest for routes in their organization at a warehouse where they have an active branch membership for that role. Load confirmation records one scan per parcel through `api.record_scan_event_v1` under the same organization and warehouse scope. In the loader role, the FieldOps task list gives one load task per parcel of each planned route (delivery, pickup and transfer alike) at the warehouses where the loader may record load scans (`route_execution_manifest.load` and `tasks.complete`), coded by the parcel barcode, so the Load action scans parcels, not shipment tracking numbers. A route leaves the list once it departs, completes or is canceled. Each task reads the parcel's load-manifest state (`pending`, `scanned` or `missing`) and carries no client reference or address.
    - The loader home (`api.resolve_fieldops_loader_today_v1`) returns data only to a caller whose active role is a held loader role with `tasks.read`. Its route, parcel and driver figures cover only live routes at warehouses where the caller holds `route_execution_manifest.load` with an active branch membership, and only with `tasks.complete`. Every other role gets the empty envelope.
    - Route list cards are surface-aware (sequence/kind/ETA/status/place) without per-tenant hardcoding.
    - FieldOps stop detail and task reads return `closeout` with the recorded state, reason code, closing time and allowed actions. Console dispatch reads the same closeout in the route stop's metadata. The stop detail includes parcel state from the shipment record, including active holds. Console dispatch reads the same parcel states from `metadata.parcel_states`.
    - Lookup and the loader's Sortation view check the caller's active FieldOps role and use permissions from that role. On first use, the app can use the account's sole FieldOps role. An account with several FieldOps roles selects one in the role switcher. Lookup uses `shipments.read` to search current assignments for drivers and riders, and current planned routes at the loader's warehouses. It excludes stops closed in Console even while the route remains active. Loader lookups require active branch membership and `route_execution_manifest.read` on the loader role that grants screen access. Sortation needs `tasks.read` and shows a loader the bays of their own warehouses.
    - When a driver shift is active, the client must attach the current `ops_session_id` to stop completion, stop exception, route-load scan-out, and departure confirmation writes so `task_events`, `scan_events`, `ops_session_events`, and `route_runs.metadata.route_departure` stay traceable through one authoritative session ledger.
    - From the loader home a loader opens the load list, bay board, inbound dock and end of day count; a trip's detail opens that trip's parcels. The loader functions (`resolve_fieldops_bay_detail_v1`, `resolve_fieldops_loader_manifest_v1`, `resolve_fieldops_inbound_dock_v1`, `resolve_fieldops_loader_day_count_v1`, `seal_fieldops_bay_v1`, `move_fieldops_bay_parcels_v1`, `mark_fieldops_load_parcel_v1`, `receive_fieldops_inbound_trip_v1`, `submit_fieldops_loader_day_count_v1`) answer only a loader with an active warehouse assignment. Each write takes an idempotency key, records a decision and needs a connection; none is queued offline. A bay's size is shown only when a `warehouse_locations` row of type `bay` sets it. The dock lists trips whose `route_runs.metadata.dest_hub_id` is one of the loader's warehouses.
    - Route departure is gated: `api.ui_confirm_route_run_departure_v1` requires `tasks.complete` plus either tenant `routes.write` (dispatchers) or assigned route ownership with `routes.read` (the assigned driver, with any supplied `ops_session_id` owned by the caller), and confirms departure only after route-load reconciliation is clean and the manifest shows the expected stop and shipment counts. Warehouse parcel scans reconcile each stop once all its parcels have been scanned; warehouse-only loaders cannot confirm departure. The same transaction moves the shipments of open `delivery` stops to the `warehouse_load_vehicle` status in `task_completion_effects_policy` (`out_for_delivery`), only from the statuses in `shipment_operation_policy.departure.allowed_statuses`. Replays, pickup stops and return stops change nothing.
    - New load scans are accepted only while the route is `planned`, for loaders, drivers and dispatchers alike. A retry can return the original receipt after departure when the same authorized actor resubmits the same route, stop and parcel with the same key. `record_scan_event_v1` refuses a fresh load scan on an `in_progress`, `completed` or `canceled` route with `route_load_not_planned` (SQLSTATE `23514`); FieldOps and Console show it in English and Arabic. Record a correction after departure with `mark_missing` or a discrepancy with a reason through `api.ui_record_route_load_action_v1`.
    - Pre-shift readiness writes (`api.submit_fieldops_vehicle_photos_v1`, `api.record_fieldops_cleaning_check_v1`, `api.pass_fieldops_pre_shift_gate_v2`) require tenant scope and `tasks.complete` + `routes.read` RBAC permissions, verify caller ownership of every registered `fieldops-evidence` photo artifact and of the target assigned route or open driver shift, and bind idempotency keys to the original actor and request payload.
    - The gate clears only when the driver has ticked every vehicle and safety check in `mobile_pre_shift_gate_policy.checklist_items` (`id`, `label`, `label_ar`, `sub`, `sub_ar`). The pass stores the ticked ids and the checks they answered. An empty list asks for nothing. `api.pass_fieldops_pre_shift_gate_v1` stays for earlier app releases and records no ticks.
    - Hold Queue shows the tenant's open holds with `hold.read` or `hold.write`; everyone else sees the holds they reported. It offers decisions when the server confirms `hold.write` (`can_decide`). Parcel induction requires `tasks.complete` with `route_execution_manifest.load` or `routes.write`. A retry returns the stored result only to the person and request the key was first used for.
  - `/mobile/settlements` (settlement ledger surface backed by `settlements` read models)
    - Settlement detail extension supports counted-amount entry with double-confirm behavior driven by `ux_safety_policy.require_double_tap_for`.
    - Settlement list cards are surface-aware (status/expected/counted) using dynamic key extraction.
    - Cash-drop handovers (`api.sign_fieldops_cash_drop_v2`) require tenant scope and `cash_drop.write`. Any supplied route must belong to the caller in the same tenant. Drivers can omit the route on a new handover only when they have no planned, active or in-progress route, in which case they use the tenant currency. A later assignment does not prevent an authorized retry with the same actor, key and inputs from returning the original receipt. Any photo must be registered to the caller for the same route, with the caller owning the stored file. A variance requires both a photo and a supervisor name.
    - End-of-route reconciliation (`api.submit_fieldops_eod_recon_v1` and `api.submit_fieldops_eod_recon_v2`) requires tenant scope, the `tasks.complete` RBAC permission, an assigned route run owned by the caller in the same tenant, and actor-bound idempotency across retries.
  - `/mobile/more` (policy controls for visibility, route view, diagnostics, and safety summaries)
    - Role preference writers (`api.submit_fieldops_role_set_v1` and `api.ui_set_fieldops_active_role_v1`) require tenant scope, a matching JWT `organization_id` claim when one is present, FieldOps RBAC permission (`tasks.read` or `fieldops_approvals.decide`), and an active RBAC assignment for the requested role in the caller's own organization; `ui_set_fieldops_active_role_v1` also requires an active caller-owned device, and `submit_fieldops_role_set_v1` binds idempotency replays to the original actor and requested role.
    - After opening a driver shift, the app confirms it through `api.read_driver_shift_session_v1` before storing and displaying the active shift. The RPC returns the caller's own open shift only when the requested device matches the recorded binding. Shift closure still uses the generic session readback.
    - The active shift card shows the start date and time in the selected app language and the display time zone from `ui_me_v1`, through the shared FieldOps time formatter. An invalid start time or zone shows the catalog "unavailable" text.
    - Diagnostics mode may apply a temporary platform override (`android`/`ios`/`scanner`) for QA parity checks; runtime platform remains the default when override is off.
    - In FieldOps V2, the identity card opens Profile and a Settings button opens Settings. Both show only what the server returns and only actions that work. Settings holds language (English or Arabic, kept on the device), theme, spacing, phone permissions, sending saved work and sign-out. After a language change the open app turns its layout at once; the native right-to-left flag applies on the next start.
    - A person with several work roles is asked for one at sign-in only while `auth_get_active_role_v1` holds none that is still assigned. The choice is saved through `auth_set_active_role_v1`; later changes are made in More or the side menu.
    - Includes connectivity + outbox summary with explicit sync action (`Sync now`) for offline-first operational clarity.
    - Diagnostics mode also shows recent outbox RPC entries so queued/failed actions remain observable without switching screens.
    - Surfaces access/module context (`scope` + enabled module labels) derived from navigation/access payloads to keep role/scope decisions visible and auditable.
    - Diagnostics mode can force online/offline simulation for QA; when enabled, effective connectivity follows the simulation toggle while runtime network remains unchanged.
    - Display preferences are operator-controlled and persisted in canonical local KV (`locale`, `direction`, `theme`); direction defaults from locale when unset, and theme uses native appearance mapping (`system`/`light`/`dark`) for platform-consistent rendering.
- FieldOps V2 breaks: while a driver shift is open, Today and More open the break sheet. `mobile_break_policy` (tenant over global) sets the lengths, the default and when a break is due. `api.start_fieldops_break_v1` and `api.end_fieldops_break_v1` record the break as an `off_duty` segment in `driver_hours_of_service`, which Console Fleet reads, and `api.read_fieldops_break_v1` restores the timer in a reopened app. Ending the shift ends the break. Breaks need a connection and are never queued, because a replay would record the wrong time. A break does not pause SLA timers or move stops.
- FieldOps V2 messages to dispatch: More and the inbox open the message sheet, with topics from `mobile_support_policy`. `api.submit_fieldops_support_message_v1` opens a support case that dispatch answers in Console Support cases. Without a connection the message waits in the outbox. Call dispatch appears only when `communication_policy.support_contacts` has a dispatcher with a phone number.
- FieldOps V2 inbox: `api.read_fieldops_inbox_v1` returns the outbound replies on the caller's own FieldOps cases, never internal notes, and `api.mark_fieldops_inbox_read_v1` stores read state. The bell on Today and More shows the unread count.
- `/mobile/diagnostics` (policy-gated internal visibility via `mobile_diagnostics_policy`)
- Background location tasking remains optional and policy-gated; when enabled, captures still write through the same Outbox + `record_location_ping_v1` path.
- Pickup route-stop execution reuses the same composer flow as delivery, but the shell should present pickup-aware labels and payload fields:
  - `api.resolve_fieldops_pickups_v1` returns only pickup stops on routes assigned to the caller, and only for the driver or rider role with `tasks.read`. Every other role gets no rows.
  - Each pickup route stop links one shipment. Scan its parcels through the `stop_parcel` command and refetch `api.resolve_fieldops_pickups_v1` after the write. For the matching `meta.route_stop_id`, `meta.picked` reflects distinct confirmed parcel barcodes when a proof count is unavailable. A shipment with no box barcodes uses its tracking barcode.
  - Dispatch moves a pickup with `api.pickup_request_reschedule_v1`, which also moves the window of its stop. It refuses once the pickup wave has started, so a driver on the road keeps the window shown at departure.
  - completion captures `confirmed_quantity`, `handover_contact_name`, `handover_notes`, and `receipt_context`
  - failure captures pickup reasons like `sender_unavailable`, `pickup_not_ready`, `access_restricted`, and `quantity_mismatch`
  - route-stop pickup exceptions still finalize the stop through the completed task-transition bridge, so the app must not invent a separate pickup state machine
- Delivery completion uses the same composer and canonical `tasks.complete` command, but selected `delivery_handover_mode` rows may require a saved recipient signature. The mobile shell must honor the lookup metadata and fail closed before queueing when signature proof is required.
  - For full or partial delivery, `api.submit_fieldops_proof_v1` requires tenant scope, `tasks.complete` permission, and route assignment to the authenticated caller. It accepts the selected handover mode and saved signature reference in the proof evidence, verifies that referenced POD artifacts and signatures are owned by the caller for the current stop (or issued by the caller through contactless signing for that stop), binds idempotency retries to the original caller, stop, and outcome, validates a supplied mode against the active lookup, and records the mode and signature reference on the completion event for the canonical signature rule. Select an available mode for every full or partial delivery.
  - The V2 proof wizard shows the active `delivery_handover_mode` rows on its first and final steps, preselects the lookup default and lists the evidence the chosen mode requires. A mode whose metadata sets `requires_signature` adds the signature step through the same rule as the older composer, and the wizard cannot commit until the signature artifact is registered. The completion sends `handover_mode` and `signature_artifact_id` at the top level and under `pod`. If the modes do not load or the list is empty, the driver reloads them and cannot complete a full or partial delivery of a delivery stop until a mode is chosen. The server requires the mode only for delivery stops, so pickup, return and other stop kinds commit without one, and a failed delivery keeps its own path.
  - When the server refuses an unavailable mode or a signature, the driver sees a translated message with the recovery step: the mode list reloads to choose again, or the signature is captured again. These refusals are never queued or retried; a queued completion the server refuses is marked dead in the outbox.
- The V2 proof wizard and the older composer let the camera rotate proof photo pixels before upload. Public tracking strips EXIF metadata, including the orientation tag, before serving the JPEG.
- Delivery POD capture must also persist canonical proof anchors: `pod.captured_at` plus a normalized proof geostamp (`latitude`, `longitude`, optional `accuracy_m`) so shipment actions, tracking, and support views all resolve from the same backend truth.
- Assigned drivers can share a short-lived customer signing link or show its QR code from the delivery task when the tenant opts in through `customer_device_sign_policy`. The Portal submits the signature to the configured intake, which stores the evidence privately. FieldOps shows receipt when the server confirms it.
- With `mid_route_injection_policy` enabled, FieldOps checks for pending offers on the driver's active route. The driving safety policy controls when FieldOps can announce an offer.
- Assigned drivers with `tasks.complete` can advance a trip or reschedule an eligible stop. Scoped route managers can also advance trips. Warehouse members with manifest load permission can record loading or sealing at their assigned branch.
- FieldOps incident reports require `tasks.complete`. General reports can omit the stop. A stop-specific report requires an assigned stop or route-management access. Damage holds require an assigned parcel or matching warehouse membership. The server checks that the caller owns the registered photo.

## Driver reassignment requests
- The row-driven route-stop command uses the existing composer and scoped candidate RPC, retaining active same-organization driver identity, capacity remaining, ETA, and distance. Missing lookup data is not an unrestricted driver chooser.
- `api.submit_fieldops_reassign_v1` requires tenant scope, `tasks.complete` permission, an active route assignment for the caller, an active same-organization target driver, and actor/request-bound idempotency replay.
- `api.release_fieldops_hub_pickup_v1` requires tenant scope, `tasks.complete` permission, and an active warehouse assignment (`route_execution_manifest.read` with an active branch membership). It then releases only a pickup at a branch where the caller holds `hub_pickup.release`, with the code issued to the recipient. Clients reach the sign-in verifier only through `api.submit_fieldops_auth_otp_v1`; `verify_fieldops_otp_v1` requires tenant scope and `tasks.complete` permission and honors `edge_fn` pre-verification only under `service_role`.
- The durable Edge command records the enqueue-time actor as an expectation. The user-authenticated preparation RPC compares it to the verified caller and stores immutable stop/source-assignment/target/reason intent with a stable client idempotency key.
- Only the service-only submit RPC builds the workflow payload. Success requires the configured binding’s task-producing step to complete and the exact Dispatch review task to exist; replay returns the same linked identities.
- A request does not move a stop. An operator uses canonical UC078 reassignment. Its exact event may close only matching linked tasks through a private owner-privilege trigger and canonical task transition, without changing JWT claims.

## Auth UX (mobile)
- For the V2 shell, the first device display-policy read can delay startup until it answers or fails. Set `EXPO_PUBLIC_FIELDOPS_DEVICE_POLICY_TIMEOUT_MS` to a whole number of milliseconds from 1 to 10,000. The default is 4,000 ms. After a failure or timeout, drivers can continue with Hi-Vis and theme selection locked. The read has one retry with backoff. If the policy is still unavailable, returning to the foreground or reconnecting can load it and apply its theme without restarting.
- Sign-in is controlled by `NEXT_PUBLIC_AUTH_METHODS` (`password` and/or `magic_link`).
- `magic_link` uses an OTP code verification flow (`verifyOtp`) to avoid deep-link coupling.
- The sign-in screen has a language switch. It saves the V2 shell's own language, so the choice holds through sign-in, the loading screens and sign-out. An Arabic build with no saved choice opens the shell in Arabic.
- Driver sign-up opens `NEXT_PUBLIC_DRIVER_SIGNUP_URL` in the browser. The app has no sign-up of its own: `driver-signup-intake` accepts only allow-listed browser origins and needs a Turnstile check. With no URL, the sign-in screen says applications are unavailable and shows no link.
- A driver with no route starts the shift first (documents, vehicle, photos and cleaning are still required), then clears the pre-shift checks against that shift. A driver with a route clears the checks first.
- After sign-in, the app resolves `mobile_shell_policy`. When `v2_enabled` is true, the driver lands in the V2 driver shell (Today, Route, stop, scan and More views) from the normal entry point. Otherwise the app shows the translated "FieldOps V2 is not enabled for this workspace" message.
- Sign-out wipes the signed-in driver's own SQLite outbox and cache rows, and secure storage. Another driver's unsent work on the same phone stays until that driver signs in again. The older screens and the V2 driver shell run the same lifecycle (`src/mobile-sign-out.ts`): clear queued work, cached data and pending evidence, end the local session, stop background location, then clear telemetry, device keys and the query cache. If clearing or the local sign-out fails, V2 tells the driver they are still signed in and offers Try again.
- Route-stop incident reporting keeps every actor/scope-bound queue receipt in one versioned KV list before outbox enqueue. Foreground and background sync retain only matched incident task/event IDs; the selected task shows each verified incident type, statement, review task, evidence count, route stop, and current source-task status only after a fresh online `api.ui_get_route_stop_incident_readback_v1` read. Offline, loading, or failed reads show pending feedback and a manual refresh path; a queued or synced action alone is not incident proof.

## Device setup (required for ingest)
- On first run (when online), register the device via `register_user_device_v1` and persist `device_id` in secure storage.
- Scan/location RPCs attach `device_id` and may be blocked by policy when missing (`mobile_ingest_policy.require_device`).
- Push token registration is controlled by `mobile_push_policy` and updates `user_devices.push_token` through the same idempotent `register_user_device_v1` path.
- Console/Portal device-governance support reads the same `public.user_devices` ledger through the registry-driven `user_devices` resource, and operator revoke flows must use `api.ui_execute_user_device_revoke_v1` so browser clients stay pinned to `db.schema=api`.
- Attestation challenge + envelope flow is controlled by `mobile_attestation_policy`; clients request one-time challenges via `issue_mobile_attestation_challenge_v1` and attach attestation metadata to ingest writes.
- Re-attestation updates the existing device record. An authorized revocation can clear its push token without a new device challenge.

## SSOT contracts (mobile)
- `ui_me_v1`
- `ui_navigation_v1` (`apps.mobile`)
- `ui_read_registry_v1`
- `ui_command_registry_v1`
- `ui_execute_command_v1`

## Offline-first Outbox (required)
- All write operations enqueue an Outbox record first (durable local storage).
- Departure requests use the same durable outbox and foreground/background drainer. An offline request stays pending until connection and server approval; it never authorizes the driver to depart. Replay must retain the original actor/scope and route/stop/task/session context. A different login or scope cannot send the previous driver's request. The server rechecks route ownership, lineage and current load reconciliation, and serializes duplicate confirmations on the route row. Show confirmed only after matching canonical `route_departure.confirmed_at` readback; a removed queue row, sync completion or failed readback is not confirmation.
- Outbox entries must include:
  - Owner user and organization (native SQLite `owner_user_id` and `owner_organization_id`; web keeps one store per owner). A signed-in driver sees, counts, sends and clears only their own rows. The app checks that the session still belongs to the owner before each send and puts unsent rows back in the queue if it does not. Background location queues nothing when the signed-in user is not the saved owner.
  - Rows from app versions without owners go to the user whose session was saved on the phone when the updated app starts, before anyone can sign in. With no saved session, they stay on the phone and are never shown or sent, because the app cannot know whose work they are.
  - `id`, `rpc`, `args`, `transport`, `created_at`, `updated_at`, `status`, `attempt_count`, `next_attempt_at`, `last_error`. The optional transport is `rpc` (including legacy SQLite rows) or `edge`; both use the same queue and recovery path.
- Sync rules:
  - Idempotent server RPCs are mandatory (dedupe on `(org,idempotency_key)` or equivalent).
  - The app must surface "Queued / Syncing / Failed" states; failures become actionable.
  - A write the server refuses for good is marked dead and stays on the device. While any dead entry is held, the older Outbox screen and the V2 More outbox card and Sync queue show "Clear dead" in English and Arabic. It asks the driver to confirm, then reports each dead entry and removes it once the server accepts the report (`clearDeadOutboxEntries` in `src/mobile-outbox-dead-clear.ts`). Entries stay when the device is offline or the server holds no matching refusal; queued and retrying writes stay. A dead departure request from the older screens keeps its route's queue ID, so it blocks a new request for that route until it is cleared. A V2 departure request queued offline gets a new queue ID each time, and V2 gates departure only on the server's route readback. Operators see each accepted discard in the shipment timeline.
  - Never "fake success" when offline; show pending state until server confirmation or explicit policy allows optimistic UI. An item is synced only when its ID appears in that sync invocation’s positive completion receipt after execution and queue removal; an absent or cleared row is not proof.
  - Route/settlement interaction telemetry (`mobile_route_navigate`, `mobile_route_contact`, `mobile_settlement_counted`) is queued through `ui_log_events_v1` for auditability and diagnostics.

### Outbox diagnostics

Outbox diagnostics preserve the complete fixed messages `AssertionError`, `Assertion failed` and `Unexpected token < in JSON`. Additional text goes through the normal redactor.

| Diagnostic text | Withholding reason |
| --- | --- |
| Database uniqueness and foreign-key details | Constraint details can include record identifiers and values. The client can still use the conflict category when available. |
| Authentication, session, signature, PIN or key messages | Free-form messages can contain credentials or identity data. |
| Prose containing ambiguous credential terms | The redactor cannot establish the source or meaning of arbitrary prose. |
| ANSI formatting or unit symbols that normalize outside the supported character set | Withholding keeps the diagnostic character boundary predictable. |
| URLs with a `code` query parameter | A query parameter can carry a one-time credential. |
| Text combining colons and `@` in a credential-shaped segment | The redactor treats ambiguous user information as sensitive. |

## Hub pickup handoff

Record a branch intake for an eligible pickup shipment to enter it in the FieldOps hub desk queue. A recipient-selected pickup uses the selected, pickup-enabled branch. Returned shipments use the resolved branch next action. Desk access requires `hub_pickup.read`. The warehouse operator template grants `hub_pickup.read` and `hub_pickup.release` for staff who send codes and release parcels. The supervisor template grants `hub_pickup.read` and `hub_pickup.recover` for staff who recover locked pickups. Assign the appropriate role and an active branch membership for that role at the hub.

The tenant's configured SMS operation template supplies the provider. Its HTTPS POST body maps `recipient_phone` and `message_text` to the provider request. `hub_pickup_verification_policy` supplies the localized message, expiry, verification attempt limit and manual send limits per pickup and staff member. The outbound worker renders the code for the claimed send, and the desk enables release after the provider accepts the message. Pickups with a delivery problem stay in the queue with the reason. When the person recording intake lacks permission to issue a code at the branch, the console shows the reason and directs them to authorized hub desk staff. The console and FieldOps show the same current blocker, including expired codes, failed SMS delivery and a locked pickup. Staff with release permission can retry delivery or send a new code when a code expired or did not reach the recipient. Reissue invalidates the previous code, preserves the remaining verification attempts and records who requested the new code and why. For a locked pickup, ask a supervisor assigned to the hub to open **Hub Pickup Desk** in FieldOps. The supervisor checks the recipient’s ID, then selects **Confirm identity and send a new code**. Recovery records the supervisor and confirmation in the decision log, applies the same manual send limits, and restores the configured attempt budget only after queuing a fresh code. Counter staff with `hub_pickup.release` verify the new code before releasing the parcels.

Release requires an online connection and accepts Latin, Arabic-Indic and extended Arabic-Indic digits. It consumes the verification, marks the shipment and its parcels delivered, and records the decision with the actor and policy version. The shipment leaves the active branch queue and the release appears in the shipment timeline.

## Implementation (write-once)
- Shared engine: `@masarx/mobile-core` provides a generic Outbox + sync loop (no business rules).
- Durable store: `@masarx/mobile-core/sqlite` implements a SQLite-backed store using `expo-sqlite` (Expo-managed; production-safe).
- Field Ops app (`apps/fieldops`) uses the Outbox for telemetry first (`ui_log_events_v1`) and expands to domain writes next (task transitions, scans, location pings) via idempotent RPCs.
- Read caching: `@masarx/mobile-core/sqlite` also provides a simple SQLite key/value cache for offline-friendly read models (cache is never SSOT).

## Safety-first UX (drivers)
- Glanceable lists, large targets, minimal text entry.
- Risky actions require confirmation patterns controlled by policy (double-tap, hold-to-confirm, supervisor unlock).
- While moving: reduce interactions (policy-driven driving mode).
  - Current speed is derived from captured location telemetry (`coords.speed`) and can be diagnostics-overridden for QA.
  - Locking is enforced by `driver_safety_policy.driving_mode` (`enabled`, `lock_when_moving`, `lock_threshold_kph`, `allowed_nav_keys_while_moving`) across module navigation and detail/action entry points.
  - Locked route map remains glanceable while blocking detail/action execution until speed drops below threshold.

## Security model (enterprise)
- No service-role secrets on device.
- Android backup is off, and Android 12+ device transfer copies nothing (`plugins/with-fieldops-android-no-backup.js`), so the offline database stays on the phone.
- All reads/writes via authenticated user JWT + RLS + SECURITY DEFINER RPCs with least-privilege grants.
- Cash drops require the effective `cash_drop.write` capability. Any attached photo must have a caller-owned registration and Storage object. New routed drops require evidence from the caller's assigned route. The cash readback also checks photo ownership for existing receipts.
- Wallet withdrawals require `finance.withdrawal.request` and use the caller's balance. The standard FieldOps money-driver policy includes that capability and `kyc.write` for onboarding. Scoped policy denials take precedence.
- KYC submissions require `kyc.write` and caller-owned registered evidence. An exact retry by the original caller can recover the receipt for an existing submission. The FieldOps sign-in RPC checks the code through its internal verifier.
- The outbox redactor handles accidental credential disclosure in supported diagnostic formats. Keep arbitrary ASCII rewrites of credential field names outside that contract. Treat messages from untrusted sources as untrusted data and use typed error codes for user-facing diagnostics.
- Device registration via `register_user_device_v1` (store push token + versions + metadata; policy-gated).
- Device attestation foundation is policy-driven (`mobile_attestation_policy`) and enforced server-side on mobile ingest ledgers:
  - Server issues one-time challenges (`issue_mobile_attestation_challenge_v1`) and validates challenge freshness/consumption.
  - Trigger-based enforcement gates `user_devices`, `scan_events`, `location_pings`, and `ops_sessions` for Field Ops events.
  - When a tenant enforces device attestation, FieldOps refuses covered writes without a registered device and requires a verified Android integrity result to register a new device. iOS devices cannot register under enforcement, so tenants with iOS drivers should keep enforcement off until iOS support lands.
  - Rollout mode is row-driven (`off|monitor|enforce`) with safe global defaults.
  - Before enabling Android enforcement, deploy both integrity Edge Functions, make a compatible FieldOps build available, and approve a schema-v2 tenant policy with `max_age_seconds`, the linked `android_cloud_project_number`, and `android_play_integrity` settings. The latter specifies the package name, app and device verdicts, licensing requirement, and per-user verification limit. Each covered write uses a fresh server challenge.
  - The Android client submits a Play Integrity Standard token through the authenticated ingress. The service verifier checks the signed package and challenge digest, freshness and tenant verdict requirements through [Play Integrity Standard verification](https://developer.android.com/google/play/integrity/standard#decrypt-verify). The ingest trigger consumes verification in the write transaction. FieldOps sends only the challenge envelope to ingest.
  - Provision `FIELDOPS_PLAY_INTEGRITY_CREDENTIALS` as a server-only Edge Function secret using service-account JSON from the app's [linked Google Cloud project](https://developer.android.com/google/play/integrity/setup). Use an isolated test package and project for live verification outside production. The mocked CI tests use generated credentials and responses.

## How to add a new mobile feature (no hardcoding)
- Add/extend a settings category + JSON schema in `schema_registry` with safe global defaults.
- Add or reuse an idempotent RPC/write-path (SECDEF) that writes to a canonical ledger/projection and logs decisions.
- Add registry rows for UI/resources/commands; do not add hardcoded screen routing.
- Add tests:
  - pgTAP for RLS/policies/ladder precedence/invariants.
  - Integration/E2E for the end-to-end mobile action (enqueue -> sync -> server ledger updated).

