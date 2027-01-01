# Data safety

## Handling and test data

Keep real data in approved production databases, identity services, private object storage and protected backups. Limit any copies in approved integrations or on devices to what the feature needs. Restrict access by role and tenant. Use structured logs with request or trace IDs and identify people and records only by opaque IDs. Keep personal values, documents, payloads and tokens out of logs and fixtures. Generate consistent synthetic data for tests and examples.

Use `logStructured` for Edge diagnostics and `emitTraceWithContext` for Node worker diagnostics. Pass fixed events, controlled status values and opaque IDs. Keep URLs, headers, payloads and exception text outside the log context. The hosted Lint job rejects newly introduced direct console diagnostics and recognized private fields in the covered runtime paths.

The [server role access matrix](../security/role-access-matrix.md) links server authorization and public-repository privacy checks to their test evidence.

## Personal data inventory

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

## Audit trail

`public.audit_events` records who did what in each organization. Rows are append-only, linked by hash every minute and removed after 90 days. `ui_verify_audit_trail_v1` reports the first edited, missing or reordered row. Triggers record changes to people, access, settings, customers, billing, integrations and fleet whichever app makes them; a column marked `!` is recorded without its value. Code that writes one of those tables must not call `record_audit_event_v1` as well. Supabase Auth `auth.audit_log_entries` rows enter the service-only `record_auth_audit_event_v1` boundary through the `auth-audit-ingest` Edge function, which is the supported caller for hosted Database Webhook delivery and replay or backfill tools. The release verifier fails closed unless the versioned [Auth Database Webhook contract](../../config/ci/auth-audit-webhook.json) is present on the managed GoTrue relation. The boundary hashes IP and session identifiers and keeps login, MFA, assurance, session, invite and recovery actions in the same trail. People with `audit_log.read` search and export the trail at Insights, Audit log. [Audit trail migration](../../supabase/migrations/20261225120300_audit_events_v1.sql) · [Auth ingestion migration](../../supabase/migrations/20261230102414_auth_audit_ingestion_v1.sql) · [Role and tampering tests](../../supabase/tests/pgtap/0zz_audit_events_v1.sql) · [Recorded tables](../../supabase/migrations/20261225120400_audit_event_capture_v1.sql)

To record an action that no audited table change already shows, call `public.record_audit_event_v1` from a `SECURITY DEFINER` function, or `api.record_audit_event_v1` from Edge code with the service role. Name actions `<area>.<what_happened>`, such as `billing.invoice_refunded`. Pass changes as `{"field": {"from": x, "to": y}}`. For settings, record the name and version and leave the value out. Keep names, addresses and other personal values out of `metadata` and `reason`.

## Retention and deletion

The approved [personal data retention schedule](../product/standards/privacy/retention-schedule.md) sets the retention periods, backup expiry, and legal-hold, destruction-request and restore-replay rules for all 14 personal-data categories above. Enforcement jobs and deletion tests land separately under [Issue #295](https://github.com/MasarX/masarx-platform/issues/295).

Use the configured [location partition purge](../../supabase/migrations/202601251090_telemetry_partitioning_config_restore_v1.sql), [communications session and rate-limit cleanup](../../supabase/migrations/202512280020_cache_cleanup_worker_webhook_nonce.sql), [tracking and geocode cache retention cleanup](../../supabase/migrations/20261225211000_tracking_geocode_retention_v1.sql) and [operational record purge](../../supabase/migrations/20261114121100_database_lint_functions_v1.sql) for their respective records. [Public tracking sessions](../../supabase/migrations/202603061345_public_tracking_policy_and_service_v1.sql) use `expires_at` to end access; the scheduled [tracking and geocode cache retention cleanup](../../supabase/migrations/20261225211000_tracking_geocode_retention_v1.sql) deletes expired tracking sessions and public tracking access events 30 days after expiry or access time and enforces the 90-day hard maximum on geocode cache rows and writes. [Issue #295](https://github.com/MasarX/masarx-platform/issues/295) tracks the remaining retention and deletion work across the personal-data categories.

Before using other personal data in production, document an approved retention period and verify deletion or anonymization from active stores, including attached objects. Include backup expiry and account for restored copies.

The [public tracking live cell cleanup](../../supabase/migrations/20261130173718_public_tracking_live_cell_expiry_v1.sql) removes a shipment's cached courier area when the shipment leaves out-for-delivery. A bounded job runs every minute to remove missed cells past the maximum configured ping age once their public refresh interval has elapsed. A publication timestamp can survive the cell briefly to enforce that interval if delivery resumes. It contains no courier identifier or location.

FieldOps discard requests use the identifiable operational log retention schedule. The rejection store expires active rows 30 days after the server refusal and an hourly job purges expired rows. The store has no archive or attachments. The timeline exposes only the action, reason and times. The [approved backup schedule](../product/standards/privacy/retention-schedule.md#backups-and-restored-copies) covers any snapshot or restore copy.
