# API versioning and deprecation policy

MasarX public APIs use an explicit URL version. New operations start under `/v1`, and the version remains part of every generated operation manifest entry. Edge Function routes keep the `/functions/v1` prefix while the canonical partner contract uses the versioned paths in `openapi.json`.

## Compatibility

Compatibility routes are identified as `compatibility` in `config/edge/functions.json` and excluded from the public operation manifest and SDK. They preserve existing provider integrations while new integrations move to the canonical versioned contract. Compatibility behavior is policy-driven and remains subject to tenant, client, sender, and role authorization.

## Deprecation and sunset

An operation is deprecated only after its registry route sets `deprecated: true`, a UTC `sunset` date, and a versioned `deprecation_link`. Deprecated runtime responses apply these headers before they are returned.

- `Deprecation: true`
- `Sunset: <HTTP-date>`
- `Link: <https://docs.masarx.example.invalid/api/versioning>; rel="deprecation"`

The published OpenAPI operation uses `deprecated: true` and `x-masarx-sunset`, and the machine-readable manifest records both values. The sunset date is the first date on which removal is allowed. Removing an operation also requires removing its registry entry and regenerating the catalog in the same change. CI rejects an undocumented public operation or stale generated artifact.

Arabic and English clients use the same version and deprecation headers. A client may localize the explanatory message, but it must preserve the machine-readable status and header values.

Runtime Edge handlers use `supabase/functions/_shared/api-deprecation.mjs` to emit the same values. The optional `EDGE_API_DEPRECATION_<FUNCTION>` JSON configuration is validated at startup, uses UTC HTTP-date formatting, and rejects links without a `/v1/` path.
