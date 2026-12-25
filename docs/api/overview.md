# API Documentation

This folder contains the public API contract for partners/clients.

- `openapi.json` - curated OpenAPI 3.1 spec for:
  - webhook intake (`POST /v1/webhook`, async event ingestion only)
  - compatibility mirror routes (`/api/...`, DB-driven via `api_route_packs` + `api_routes`)
- `index.html` - lightweight API reference viewer (loads `openapi.json` via Scalar).

Notes:
- The runtime behavior is policy-driven (`webhook_ingest_policy`, route packs) and may vary by source/client/sender.
- The public contract stays stable; internal DB objects and workflows remain row-driven and can evolve without changing client-visible shapes.
- `/v1/webhook` is for asynchronous inbound events only; it is not the synchronous shipment command API surface.
- `/v1/webhook` replays the previously emitted ACK for duplicate `event.id` / `Idempotency-Key` values instead of creating a second intake record.
- Signed webhooks: `x-signature` (or the header the source sets) carries the HMAC of the raw request body. When the source also sets a timestamp header, that header is required and must hold the current Unix time (10-digit seconds or 13-digit milliseconds), and the HMAC covers `<timestamp>.<raw body>` with the header value exactly as sent. A delivery outside the tolerance (300 seconds unless configured) is rejected.
- With a timestamp header set, each signature is accepted once: the same signed request under another `Idempotency-Key` gets HTTP 409 `webhook_signature_replayed`. A retry with the original key still gets the original ACK, while its timestamp is within the tolerance. Sources without a timestamp header keep signing the body alone.
- The source's hourly limit counts webhook and gateway requests together. Over the limit, both return HTTP 429 `rate_limited` with `Retry-After` in seconds. Request bodies are limited to 2 MB (HTTP 413).
- Webhook shipment defaults are source-bound and fail closed: shipment-creating events require an active sender/client binding, an event mapping that resolves to a typed shipment intent such as `shipment.create`, terminal inbox readback, and workflow/shipment lineage before Console can treat the event as successful shipment intake.
- A `shipment.create` event without a source-bound follow-up can receive HTTP 202 through the resolved intake policy. That receipt carries no reserved shipment or tracking number.
- An `accepted_async` ACK confirms intake, not completion of a cancellation or reschedule. Confirm the downstream workflow's terminal outcome using its workflow/correlation identifiers.
- Inbound `shipment.canceled` and `shipment.cancelled` both normalize to the `shipment.delete` intent. Inbound `shipment.rescheduled` normalizes to `shipment.reschedule`, which is also accepted directly. These names are not the internal emitted events: cancellation records `shipment_action.delete`, while delivery-slot reservation records `shipment_action.delivery_slot_reserved`.
- The reschedule handler requires a valid `slot_date` in workflow context or the resolved payload. `delivery.requested_date` is not a native alias: a source adopting that provider shape must explicitly map it to context `slot_date` before the handler runs. Mapping and workflow health must be verified before traffic is enabled.
- `/api/...` routes are compatibility/provider-mirror ingress adapters, not the long-term canonical MasarX shipment write contract.
- `/api/...` route responses are decided per route policy (`proxy` or `accepted_async`); shipment-creating routes default to workflow-engine processing, provider dispatch, canonical shipment readback, and Console-visible request/workflow/shipment lineage.
- Regenerate the OpenAPI artifact from SSOT (DB route packs) with: `node scripts/docs/generate-public-openapi.js`.
- Legacy URL-token support remains accepted for onboarding compatibility, but header auth is preferred. `?token=<token>` is migration-only and deprecated; `/t/<token>/...` is compatibility-only and also treated as legacy posture.
