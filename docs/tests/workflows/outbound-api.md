# Workflow: Outbound API Templates & Provider Calls

Although full HTTP callouts are mocked in local development, we validate the configuration scaffolding that powers them.

## Seed Baseline

- Provider `twilio_sms` (`providers`).
- Auth config secret `signing_secret` is stored in Supabase Vault (referenced by `provider_auth_configs.credentials_vault_id`); resolve via `public.get_provider_auth_credential(<auth_config_id>, 'signing_secret')` (service_role).
- Operation templates and rate limits are currently smoke-tested via SQL snapshots.

## Regression Checklist

| Scenario | Command | Validation |
| --- | --- | --- |
| Provider present & enabled | `node scripts/data/seed-test-data.js` (implicit) | `SELECT name, enabled FROM providers WHERE name = 'twilio_sms';` |
| Auth config accessible | Same | `SELECT auth_type, credentials_vault_id FROM provider_auth_configs WHERE provider_id = ...;` |
| Auth secret resolvable (service_role) | Same | `SELECT public.get_provider_auth_credential(<auth_config_id>, 'signing_secret');` |
| Mapping config connected to operation_template | Same | `SELECT mapping_config_id FROM operation_templates WHERE provider_id = ...;` |
| Saved operation template HTTP method | Hosted [Mapping Studio integration suite](../../../tests/integration/mapping-studio-runtime-save.test.js) | The tenant-scoped resource read returns the persisted `method` and omits raw request templates. A read of another tenant's template returns no row. |
| Worker registry knows about outbound API handler | `npm run test:integration` (`partition-functions` + existing suites) | `SELECT handler_key FROM worker_action_handlers WHERE handler_key = 'call_supplier_api';` |

## Label renderer receipts

New leased label renderer jobs return a negative, JavaScript-safe integer request ID. The job UUID is the lease identifier. The receipt ID remains stable through claim and completion. Positive receipt IDs issued before the cutover use the same readback while existing work drains. The label print handler and workflow output readback accept both ranges.

## Catalog subscriptions and sample sends

An active schema can be used for samples. For a live subscription, check `public.webhook_live_schema_supported_v1(event_key, version)`. It requires an active contract visible to the caller and an enabled shipment status emitter for `shipment.status_changed` v1. Publishing another catalog version alone never adds live support. The subscription writer repeats the check at save time.

For samples, pass `"test_only": true` to `public.upsert_webhook_subscription_v1` with the destination, event key and schema version. The enabled binding accepts test sends and stays out of live routing even when a serializer ships. Use a separate destination to test another version of a live event. Setting `"enabled": false` stops an existing binding without changing its filter or version, including after the schema is retired. Supply the expected version to reject stale stops.

Bindings created before live delivery was available stay sample-only. Updates preserve omitted fields. To promote a sample, specify `"test_only": false`, `"enabled": true` and the intended `schema_version`. To change the version or filter, include its current value as `expected_schema_version` or `expected_filter`. A stale value rejects the entire update.

[Subscription contract](../../../supabase/migrations/20261230131513_webhook_live_schema_support_v1.sql) · [Rollout and sample tests](../../../supabase/tests/pgtap/0zz_webhook_live_schema_support_v1.sql)

## Rendered provider examples

Each example shows one request at dispatch and the part of the provider response MasarX uses. The JSON envelope groups the HTTP method, URL, headers, and body for readability. A null body means there is no HTTP body. Hosts, contacts, IDs, and credential placeholders are synthetic. Tenant-configured operations can supply their own URL, headers, and body. Workflows can read the job result and apply the relevant response mapping.

For leased calls, the worker records the upstream HTTP status, headers, and body. A 2xx marks transport success. Other statuses and transport errors go through the failure handler, which uses the configured retry policy and attempt limit. The provider-specific processing below can still report a failed attempt after a successful HTTP exchange. [Edge dispatch and finalization](../../../supabase/functions/api-caller/index.ts#L456-L466), [HTTP success and failure](../../../supabase/functions/api-caller/index.ts#L510-L543), [retry and terminal-failure fixtures](../../../tests/integration/outbound-queue.test.js#L1175-L1215).

### Configured communications and webhooks

The configured communications sender selects an operation template by channel. These SMS, email, and voice examples use the sender's fallback payload when there is no body template. With a response mapping, the worker reads the mapped `message_id` or `id` and records the attempt as `sent` after HTTP success. The shipment-created SMS and public-tracking email/SMS flows also enqueue `comms://` notification intents. Their enqueue receipts use `queued` and `outbound_call_id`. [Channel selection](../../../supabase/migrations/20261123046600_scope_outbound_provider_and_plugin_approval.sql#L157-L172), [communications request and receipt](../../../supabase/migrations/20261123046600_scope_outbound_provider_and_plugin_approval.sql#L291-L358), [response processing](../../../supabase/migrations/202512162060_outbound_comms_usage_tracking_nonblocking.sql#L77-L101), [shipment-created SMS fixture](../../../tests/integration/workflows/ui-create-shipment.test.js#L597-L619), [public-tracking notification fixture](../../../tests/integration/comms-notification-dispatch.test.js#L589-L625).

#### SMS send (`comms_sms`)

Twilio is a seeded provider. The synthetic SMS operation fixture uses a configurable POST endpoint. The empty success body illustrates a send with no mapped message ID. [Synthetic SMS operation](../../../supabase/tests/pgtap/0zz_outbound_provider_and_plugin_approval_organization_v1.sql#L84-L92).

```json
{
  "request": {
    "method": "POST",
    "url": "https://provider.example.invalid/send",
    "headers": {"content-type": "application/json"},
    "body": {"message_text": "Test shipment dispatched", "recipient": {"id": "00000000-0000-4000-8000-0000000000a1", "phone_number": "+12025550123"}}
  },
  "response": {"status": 200, "body": {}}
}
```

#### Email send (`comms_email`)

The selected template defines the email provider's HTTP contract. This illustrates the shared fallback request and an HTTP acknowledgement without a mapped message ID. [Configured request and fallback payload](../../../supabase/migrations/20261123046600_scope_outbound_provider_and_plugin_approval.sql#L291-L330).

```json
{
  "request": {
    "method": "POST",
    "url": "https://provider.example.invalid/email",
    "headers": {"content-type": "application/json"},
    "body": {"message_text": "Test shipment dispatched", "recipient": {"id": "00000000-0000-4000-8000-0000000000a1", "email": "recipient@example.invalid"}}
  },
  "response": {"status": 200, "body": {}}
}
```

#### Voice send (`comms_voice`)

The sender accepts both `voice` and `call` as channel names for this operation. The selected operation template supplies the provider's HTTP contract. [Channel aliases](../../../supabase/migrations/20261123046600_scope_outbound_provider_and_plugin_approval.sql#L157-L164), [configured request and fallback payload](../../../supabase/migrations/20261123046600_scope_outbound_provider_and_plugin_approval.sql#L291-L330).

```json
{
  "request": {
    "method": "POST",
    "url": "https://provider.example.invalid/voice",
    "headers": {"content-type": "application/json"},
    "body": {"message_text": "Test shipment dispatched", "recipient": {"id": "00000000-0000-4000-8000-0000000000a1", "phone_number": "+12025550123"}}
  },
  "response": {"status": 200, "body": {}}
}
```

#### 360dialog WhatsApp text (`comms_whatsapp`)

The send mapping takes the provider message ID from `messages[0].id`. Provider acceptance records a sent attempt. Later delivery receipts update its delivery status. [Text request defaults](../../../supabase/migrations/202512132040_provider_defaults_whatsapp_send_templates.sql#L17-L32), [send and delivery fixtures](../../../tests/integration/comms-notification-dispatch.test.js#L439-L500).

```json
{
  "request": {
    "method": "POST",
    "url": "https://provider.example.invalid/v1/messages",
    "headers": {"content-type": "application/json", "D360-API-KEY": "<api-key>"},
    "body": {"to": "12025550123", "recipient_type": "individual", "type": "text", "messaging_product": "whatsapp", "text": {"body": "Test shipment dispatched"}}
  },
  "response": {"status": 200, "body": {"messages": [{"id": "TEST-MESSAGE-1", "status": "accepted"}]}}
}
```

#### 360dialog WhatsApp template (`dialog360_send_whatsapp_status_v1`)

The template send uses the same endpoint and response message ID. The seeded response mapping also declares optional `messages[0].status` and `messages[0].timestamp`. The adapter throws on a non-2xx response. [Template request and HTTP handling](../../../scripts/clients/dialog360.js#L284-L330), [seeded response mapping](../../../supabase/migrations/202510150223_seed_workflow_templates.sql#L83-L98).

```json
{
  "request": {
    "method": "POST",
    "url": "https://provider.example.invalid/v1/messages",
    "headers": {"content-type": "application/json", "D360-API-KEY": "<api-key>"},
    "body": {"to": "12025550123", "type": "template", "messaging_product": "whatsapp", "template": {"name": "test_shipment_status", "language": {"code": "en_US"}, "components": []}}
  },
  "response": {"status": 200, "body": {"messages": [{"id": "TEST-MESSAGE-2"}]}}
}
```

#### Client status webhook (`client_webhook`)

This policy passes the raw carrier event through and adds bearer authentication at dispatch. HTTP 204 acknowledges delivery. The client webhook requires no response body fields. [Forwarding contract](../../../supabase/migrations/202512291300_logestechs_status_webhook_mirror.sql#L857-L917), [policy fixture](../../../tests/integration/workflows/logestechs-status-webhook-mirror.test.js#L181-L198), [event fixture](../../../tests/integration/workflows/logestechs-status-webhook-mirror.test.js#L271-L311).

```json
{
  "request": {
    "method": "POST",
    "url": "https://client.example.invalid/webhooks/logestechs",
    "headers": {"content-type": "application/json", "authorization": "Bearer <bearer-token>"},
    "body": {"packageId": 101, "newStatus": "DELIVERED_TO_RECIPIENT", "barcode": "TEST-SHIPMENT-1", "time": 1780000000000}
  },
  "response": {"status": 204, "body": null}
}
```

A client can turn on signing. Each request then carries `x-masarx-signature: t=<unix seconds>,v1=<hex>`, where `v1` is the HMAC-SHA256 of `<t>.<request body>` with the client's signing key. For one day after a key change there are two `v1` values, one for each key; accept the request if either matches, and refuse an old `t`. Changes made inside MasarX, test sends and partner updates that the client turned on use the body `{"event": "shipment.status_changed" | "test", ...}` with named shipment fields; an operator can choose to pass on the partner message instead ([payload choice](../../../supabase/migrations/20261226190430_client_updates_named_fields_v1.sql#L1-L659)). [Signature](../../../supabase/functions/api-caller/client-signature.mjs#L1-L37), [signature test](../../../tests/unit/edge/api-caller-client-signature.test.js#L1-L74), [self-service contract](../../../supabase/migrations/20261226190420_client_updates_self_service_v1.sql#L1-L705).

#### Plugin-defined HTTP operation (`provider_api`)

An approved plugin materializes HTTP operations from its configuration. This synthetic fixture leaves both the request and response mapping empty. The linked workflow step records the upstream status, headers, and body. [Workflow result](../../../supabase/migrations/202601151240_outbound_finalize_workflow_step.sql#L69-L102), [operation materialization](../../../supabase/migrations/20261020050000_integration_plugin_outbound_handler_v1.sql#L14-L37), [operation fixture](../../../supabase/tests/pgtap/0zz_integration_plugin_studio_v1.sql#L90-L119).

```json
{
  "request": {"method": "POST", "url": "https://provider.example.invalid/plugin", "headers": {"content-type": "application/json"}, "body": {}},
  "response": {"status": 200, "body": {}}
}
```

#### On-call WhatsApp alert (`ops_oncall_whatsapp_alert_v1`)

The alert operation renders its text into `text.body` and uses the same WhatsApp message ID mapping. [Alert operation template](../../../supabase/migrations/202512141601_alert_delivery_ssot_refactor.sql#L177-L205), [dispatch auth](../../../supabase/migrations/202512271805_ops_oncall_whatsapp_auth_hygiene.sql#L10-L44), [provider response mapping](../../../supabase/migrations/202510150223_seed_workflow_templates.sql#L83-L98).

```json
{
  "request": {
    "method": "POST",
    "url": "https://provider.example.invalid/v1/messages",
    "headers": {"content-type": "application/json", "D360-API-KEY": "<api-key>"},
    "body": {"to": "12025550123", "type": "text", "messaging_product": "whatsapp", "text": {"body": "Test alert"}}
  },
  "response": {"status": 200, "body": {"messages": [{"id": "TEST-MESSAGE-3"}]}}
}
```

### Logestechs carrier operations

Gateway examples show the upstream provider exchange. The route supplies `company-id` from the provider account. Routes that use `body_fields` inject the configured `email` and `password` at dispatch. [Account header override](../../../supabase/migrations/202602250620_logestechs_v2_canonical_route_reconcile_v1.sql#L489-L537), [dispatch-time body fields](../../../supabase/migrations/202601300570_get_job_call_spec_vault_credentials_fixup.sql#L205-L227).

#### Create shipment (`logestechs_v2_create_shipment_by_email`)

The workflow reads the shipment ID, reference, tracking number, and optional promised delivery date through the route's extraction paths. The example uses `id`, `barcode`, and `expectedDeliveryDate`. The route's client-facing 202 acknowledges intake. The upstream response below supplies the values used to materialize the shipment. The provider smoke fixture also flags `error` or `status: ERROR` as failures. [Route and extraction](../../../supabase/migrations/202602250620_logestechs_v2_canonical_route_reconcile_v1.sql#L137-L222), [response processing](../../../supabase/migrations/202603111030_shipment_create_duplicate_contract_v1.sql#L555-L557), [date extraction](../../../supabase/migrations/202603111030_shipment_create_duplicate_contract_v1.sql#L726-L735), [smoke fixture](../../../tests/integration/workflows/outbound-3pl.test.js#L11-L35).

```json
{
  "request": {
    "method": "POST",
    "url": "https://provider.example.invalid/api/ship/request/by-email",
    "headers": {"content-type": "application/json", "company-id": "999999"},
    "body": {
      "email": "account@example.invalid", "password": "<password>", "pkgUnitType": "METRIC",
      "pkg": {
        "serviceType": "STANDARD", "shipmentType": "REGULAR", "integrationSource": "TEST-INTEGRATION",
        "senderName": "Test Sender", "senderPhone": "+12025550124", "receiverName": "Test Receiver",
        "receiverPhone": "+12025550123", "quantity": 1, "invoiceNumber": "TEST-INVOICE-1", "supplierInvoice": "TEST-INVOICE-1"
      },
      "destinationAddress": {"addressLine1": "1 Test Street", "city": "Test City", "country": "SA"}
    }
  },
  "response": {"status": 200, "body": {"id": "TEST-PACKAGE-1", "barcode": "TEST-SHIPMENT-1", "expectedDeliveryDate": "2026-01-01"}}
}
```

#### Legacy workflow shipment create (`logestechs_create_shipment_v1`)

Existing installations can still have this operation template. Its flat request uses Basic auth. The seeded mapping uses `status` with `SUCCESS` or `OK`, and maps `data.shipmentId`, `data.orderId`, `status`, and `message`. [Legacy request and response mapping](../../../supabase/migrations/202510150223_seed_workflow_templates.sql#L58-L74), [request fields](../../../supabase/migrations/202510150223_seed_workflow_templates.sql#L128-L166), [upgrade compatibility](../../../supabase/migrations/20261121141000_vendor_connection_placeholders.sql#L20-L24).

```json
{
  "request": {
    "method": "POST",
    "url": "https://provider.example.invalid/api/v2/shipments",
    "headers": {"content-type": "application/json", "authorization": "Basic <basic-credentials>", "x-trace-id": "TEST-TRACE-1"},
    "body": {
      "companyId": "999999", "serviceType": "STANDARD", "shipmentType": "REGULAR", "integrationSource": "TEST-INTEGRATION",
      "senderName": "Test Sender", "senderPhone": "+12025550124", "receiverName": "Test Receiver", "receiverPhone": "+12025550123",
      "cod": 0, "description": "Test shipment", "destinationVillage": "Test City", "packageItems": []
    }
  },
  "response": {"status": 200, "body": {"status": "SUCCESS", "message": "Test shipment created", "data": {"shipmentId": "TEST-PACKAGE-1", "orderId": "TEST-ORDER-1"}}}
}
```

#### Update shipment (`logestechs_v2_update_package`)

Postprocessing uses the completed job's 2xx status and the request address to reconcile the shipment. An unsuccessful upstream response skips the shipment update. [Route policy](../../../supabase/migrations/202604071330_uc178_provider_update_contract_v1.sql#L123-L174), [success guard](../../../supabase/migrations/202604071330_uc178_provider_update_contract_v1.sql#L306-L334), [request and response fixture](../../../tests/integration/workflows/api-gateway-provider-update.test.js#L429-L490).

```json
{
  "request": {
    "method": "PUT",
    "url": "https://provider.example.invalid/api/guests/999999/packages/TEST-PACKAGE-1",
    "headers": {"content-type": "application/json", "company-id": "999999"},
    "body": {"email": "account@example.invalid", "password": "<password>", "destinationAddress": {"addressLine1": "2 Test Street", "city": "Test City", "country": "SA"}}
  },
  "response": {"status": 200, "body": {}}
}
```

#### Cancel shipment (`logestechs_v2_cancel_package`)

Postprocessing checks for a completed job and a 2xx status before looking up the shipment from the route's `shipmentId` and applying the cancellation. A failed upstream cancel skips the local cancellation. [Cancel route](../../../supabase/migrations/202602250620_logestechs_v2_canonical_route_reconcile_v1.sql#L255-L282), [cancel success guard](../../../supabase/migrations/202512301932_api_gateway_postprocess_create_cancel.sql#L654-L687), [unsuccessful upstream fixture](../../../supabase/tests/pgtap/053_api_gateway_logestechs_v2_cancel_upstream_guard.sql#L353-L379).

```json
{
  "request": {
    "method": "PUT",
    "url": "https://provider.example.invalid/api/guests/999999/packages/TEST-PACKAGE-1/cancel",
    "headers": {"content-type": "application/json", "company-id": "999999"},
    "body": {"email": "account@example.invalid", "password": "<password>"}
  },
  "response": {"status": 200, "body": {}}
}
```

#### Print carrier label PDF (`logestechs_v2_print_packages_pdf`)

The proxy forwards the provider's HTTP status and PDF payload. The body placeholder represents PDF bytes. The Edge worker transports binary bytes in an internal `__edge_encoding: base64` and `data` envelope. [PDF route](../../../supabase/migrations/202602250620_logestechs_v2_canonical_route_reconcile_v1.sql#L312-L326), [request builder](../../../scripts/clients/logestechs.js#L455-L462), [Edge response encoding](../../../supabase/functions/api-caller/egress.mjs#L266-L281).

```json
{
  "request": {"method": "POST", "url": "https://provider.example.invalid/api/guests/999999/packages/pdf", "headers": {"content-type": "application/json", "company-id": "999999"}, "body": {"ids": ["TEST-PACKAGE-1"]}},
  "response": {"status": 200, "headers": {"content-type": "application/pdf"}, "body": "<pdf-bytes>"}
}
```

The following login and read routes proxy the upstream HTTP status and body without a workflow response mapping. The body placeholders represent opaque upstream payloads. Read routes forward the incoming query string when present.

#### Customer login (`logestechs_v2_login_by_email`)

[Login route and body auth](../../../supabase/migrations/202602250620_logestechs_v2_canonical_route_reconcile_v1.sql#L355-L376), [request builder](../../../scripts/clients/logestechs.js#L388-L416).

```json
{
  "request": {
    "method": "POST", "url": "https://provider.example.invalid/api/auth/customer/login",
    "headers": {"content-type": "application/json", "company-id": "999999"},
    "body": {"email": "account@example.invalid", "password": "<password>", "companyId": "999999", "device": {"operatingSystem": "automation", "UUID": "00000000-0000-4000-8000-0000000000a1"}}
  },
  "response": {"status": 200, "body": "<provider-response>"}
}
```

#### List villages (`logestechs_v2_get_villages`)

[Villages route](../../../supabase/migrations/202602250620_logestechs_v2_canonical_route_reconcile_v1.sql#L406-L423).

```json
{
  "request": {"method": "GET", "url": "https://provider.example.invalid/api/addresses/villages", "headers": {"company-id": "999999"}, "body": null},
  "response": {"status": 200, "body": "<provider-response>"}
}
```

#### Read package status (`logestechs_v2_get_package_status`)

[Package status route](../../../supabase/migrations/202602250620_logestechs_v2_canonical_route_reconcile_v1.sql#L425-L442).

```json
{
  "request": {"method": "GET", "url": "https://provider.example.invalid/api/guests/packages/status", "headers": {"company-id": "999999"}, "body": null},
  "response": {"status": 200, "body": "<provider-response>"}
}
```

#### Read company info by domain (`logestechs_v2_get_company_info_by_domain`)

[Company info route](../../../supabase/migrations/202602250620_logestechs_v2_canonical_route_reconcile_v1.sql#L443-L460).

```json
{
  "request": {"method": "GET", "url": "https://provider.example.invalid/api/guests/companies/info-by-domain", "headers": {"company-id": "999999"}, "body": null},
  "response": {"status": 200, "body": "<provider-response>"}
}
```

#### Track packages (`logestechs_v2_get_packages_tracking`)

[Tracking route](../../../supabase/migrations/202602250620_logestechs_v2_canonical_route_reconcile_v1.sql#L461-L478), [proxy contract fixture](../../../supabase/tests/pgtap/051_api_gateway_logestechs_v2_read_routes.sql#L208-L267).

```json
{
  "request": {"method": "GET", "url": "https://provider.example.invalid/api/guests/999999/packages/tracking", "headers": {"company-id": "999999"}, "body": null},
  "response": {"status": 200, "body": "<provider-response>"}
}
```

### Geocoding and address extraction

A geocoding attempt needs both mapped coordinates and HTTP 2xx. No match or missing coordinates yields a failed attempt. [Geocoding response handler](../../../supabase/migrations/202601120930_geocoding_short_code_line2.sql#L105-L130).

#### HERE forward geocoding (`geocoding_here_forward_v1`)

The mapping reads the first item's position, title, relevance, and address, and retains `items` for readback. In the address, `state` takes precedence over `county` for the province. Query parameters come from the operation template and the API key is supplied at dispatch. [Request method and response mapping](../../../supabase/migrations/202511281000_geocoding_provider_templates_resync.sql#L35-L83), [query fields](../../../supabase/migrations/202512251650_geocoding_here_short_code_query_hints.sql#L18-L35), [auth](../../../supabase/migrations/202512170900_geocoding_reverse_auth_injection_hygiene_fix.sql#L10-L33), [address fields](../../../supabase/migrations/202512251630_geocoding_here_forward_mapping_short_code_fields.sql#L14-L31), [province fallback](../../../supabase/migrations/202512251710_geocoding_here_forward_province_fallback.sql#L14-L24).

```json
{
  "request": {"method": "GET", "url": "https://provider.example.invalid/v1/geocode?q=1%20Test%20Street&lang=en&limit=1&apiKey=%3Capi-key%3E", "headers": {"accept": "application/json"}, "body": null},
  "response": {
    "status": 200,
    "body": {"items": [{"position": {"lat": 24.5, "lng": 46.5}, "title": "1 Test Street", "scoring": {"relevance": 0.99}, "address": {"city": "Test City", "district": "Test District", "street": "Test Street", "houseNumber": "1", "state": "Test Province", "countryCode": "SAU", "postalCode": "00000"}}]}
  }
}
```

#### HERE reverse geocoding (`geocoding_here_reverse_v1`)

The request supplies coordinates in `at`. The mapping reads the first item's position, title, relevance, and address components, including `address.county` for the province. [Reverse request](../../../supabase/migrations/202512011422_geocoding_reverse_template_apply.sql#L70-L87), [dispatch-time auth](../../../supabase/migrations/202512170900_geocoding_reverse_auth_injection_hygiene_fix.sql#L35-L58), [active reverse mapping](../../../supabase/migrations/202601051730_here_reverse_mapping_fix.sql#L10-L32).

```json
{
  "request": {"method": "GET", "url": "https://provider.example.invalid/v1/revgeocode?at=24.5%2C46.5&lang=en&limit=1&apiKey=%3Capi-key%3E", "headers": {"accept": "application/json"}, "body": null},
  "response": {
    "status": 200,
    "body": {"items": [{"position": {"lat": 24.5, "lng": 46.5}, "title": "1 Test Street", "scoring": {"relevance": 0.99}, "address": {"city": "Test City", "district": "Test District", "street": "Test Street", "houseNumber": "1", "county": "Test Province", "countryCode": "SAU", "postalCode": "00000"}}]}
  }
}
```

#### Google forward geocoding fallback (`geocoding_google_forward_v1`)

The mapping reads `results[0].geometry.location.lat`, `lng`, `formatted_address`, `place_id`, and the full `geometry` object from the first result. [Google request and mapping](../../../supabase/migrations/202511281000_geocoding_provider_templates_resync.sql#L125-L175), [query fields](../../../supabase/migrations/202511281000_geocoding_provider_templates_resync.sql#L204-L208).

```json
{
  "request": {"method": "GET", "url": "https://provider.example.invalid/maps/api/geocode/json?address=1%20Test%20Street&language=en&key=%3Capi-key%3E", "headers": {"accept": "application/json"}, "body": null},
  "response": {"status": 200, "body": {"results": [{"geometry": {"location": {"lat": 24.5, "lng": 46.5}}, "formatted_address": "1 Test Street", "place_id": "TEST-PLACE-1"}]}}
}
```

#### AI address extraction (`geo_ai_extract_address_v1`)

The workflow parses the JSON string at `choices[0].message.content` and reads `country_iso2`, `city`, and `district`. An absent or non-string value reports `content_missing`. A string that fails to decode to an object reports `invalid_json`. The example abbreviates the system prompt. [Operation template and response path](../../../supabase/migrations/202601030100_geocoding_ai_extract_openai.sql#L266-L309), [response parser](../../../supabase/migrations/202601030100_geocoding_ai_extract_openai.sql#L680-L740).

```json
{
  "request": {
    "method": "POST", "url": "https://provider.example.invalid/v1/chat/completions",
    "headers": {"content-type": "application/json", "accept": "application/json", "authorization": "Bearer <bearer-token>"},
    "body": {"model": "gpt-4o-mini", "temperature": 0, "response_format": {"type": "json_object"}, "messages": [{"role": "system", "content": "Extract test address components as JSON."}, {"role": "user", "content": "1 Test Street, Test District, Test City"}]}
  },
  "response": {"status": 200, "body": {"choices": [{"message": {"content": "{\"country_iso2\":\"SA\",\"city\":\"Test City\",\"district\":\"Test District\"}"}}]}}
}
```

### Internal label renderer operations

The leased dispatcher attaches the renderer credentials when it sends the request. Renderer requests use the same URL and select the operation from the body. [Dispatch headers](../../../supabase/functions/api-caller/renderer-auth.mjs#L42-L49), [renderer operation selection](../../../supabase/functions/label-renderer/auth.mjs#L3-L12).

#### Print labels (`label_renderer_print`)

This print example returns a bundle. Workflow readback resolves the nested `bundle.signed_url`, `bundle.file_url`, or `bundle.file_path` depending on the configured return mode. An HTTP error becomes `label_print_execute_http_error`. [Print request](../../../supabase/functions/label-renderer/index.ts#L191-L215), [workflow HTTP error handling](../../../supabase/migrations/20261204054842_renderer_outbound_request_ids.sql#L435-L453), [bundle print response](../../../supabase/functions/label-renderer/index.ts#L5265-L5285), [workflow URL readback](../../../supabase/migrations/20261204054842_renderer_outbound_request_ids.sql#L804-L824), [path readback](../../../supabase/migrations/20261204054842_renderer_outbound_request_ids.sql#L887-L900).

```json
{
  "request": {
    "method": "POST", "url": "https://renderer.example.invalid/functions/v1/label-renderer",
    "headers": {"content-type": "application/json", "authorization": "Bearer <gateway-token>", "x-masarx-renderer-token": "<renderer-token>"},
    "body": {"organization_id": "00000000-0000-4000-8000-0000000000a1", "print": {"organization_id": "00000000-0000-4000-8000-0000000000a1", "shipments": [{"shipment_id": "00000000-0000-4000-8000-0000000000a2"}]}}
  },
  "response": {"status": 200, "body": {"status": "ok", "mode": "print_sync", "artifact_kind": "bundle", "bundle": {"file_path": "TEST-LABELS.pdf", "file_url": "https://storage.example.invalid/TEST-LABELS.pdf", "signed_url": null}}}
}
```

#### Bundle labels (`label_renderer_bundle`)

Bundle responses expose the corresponding artifact fields at the body root. A failed bundle can return an HTTP error with `status: failed` and `reason`. [Bundle request](../../../supabase/functions/label-renderer/index.ts#L217-L226), [bundle failure](../../../supabase/functions/label-renderer/index.ts#L5859-L5867), [artifact response](../../../supabase/functions/label-renderer/index.ts#L5941-L5958).

```json
{
  "request": {
    "method": "POST", "url": "https://renderer.example.invalid/functions/v1/label-renderer",
    "headers": {"content-type": "application/json", "authorization": "Bearer <gateway-token>", "x-masarx-renderer-token": "<renderer-token>"},
    "body": {"bundle": {"organization_id": "00000000-0000-4000-8000-0000000000a1", "label_ids": ["00000000-0000-4000-8000-0000000000a2"]}}
  },
  "response": {"status": 200, "body": {"status": "ok", "file_path": "TEST-BUNDLE.pdf", "file_url": "https://storage.example.invalid/TEST-BUNDLE.pdf", "signed_url": null}}
}
```

#### Process label jobs (`label_renderer_jobs`)

A single-job response includes `status`, `job_id`, and the `file_url` for a successful render. A render failure can return HTTP 200 with body `status: failed`, `reason`, and `error_class`. HTTP 204 means the renderer leased no jobs. Batch calls return `counts` and `jobs`. The renderer records individual job outcomes in the database. [Lease request](../../../supabase/functions/label-renderer/index.ts#L6062-L6086), [single-job response](../../../supabase/functions/label-renderer/index.ts#L6155-L6187), [batch response](../../../supabase/functions/label-renderer/index.ts#L6190-L6236).

```json
{
  "request": {
    "method": "POST", "url": "https://renderer.example.invalid/functions/v1/label-renderer",
    "headers": {"content-type": "application/json", "authorization": "Bearer <gateway-token>", "x-masarx-renderer-token": "<renderer-token>"},
    "body": {"organization_id": "00000000-0000-4000-8000-0000000000a1", "job_ids": ["00000000-0000-4000-8000-0000000000a2"], "max_jobs": 1}
  },
  "response": {"status": 200, "body": {"status": "ok", "job_id": "00000000-0000-4000-8000-0000000000a2", "file_url": "https://storage.example.invalid/TEST-LABEL.pdf", "metadata": {}}}
}
```
