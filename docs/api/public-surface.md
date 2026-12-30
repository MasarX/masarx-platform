# Public API surface

> Generated from `config/edge/functions.json`. Browser-only and internal classifications remain in the private audit artifact.

| Edge Function | Surface | Route | Auth | Published | English boundary | الحد العربي |
| --- | --- | --- | --- | --- | --- | --- |
| `api-caller` | compatibility | `/functions/v1/api-caller` | supabase_jwt | yes | Compatibility adapter | مسار توافق |
| `webhook-receiver` | public | `/functions/v1/webhook-receiver` | public_no_jwt | yes | Tenant and role scoped | محدد بالمستأجر والصلاحية |
| `webhook-receiver` | public | `/functions/v1/webhook-receiver/{token}` | public_no_jwt | yes | Tenant and role scoped | محدد بالمستأجر والصلاحية |
| `api-gateway` | compatibility | `/functions/v1/api-gateway` | public_no_jwt | yes | Compatibility adapter | مسار توافق |
| `api-gateway` | compatibility | `/functions/v1/api-gateway/{upstream_path}` | public_no_jwt | yes | Compatibility adapter | مسار توافق |
| `api-gateway` | compatibility | `/functions/v1/api-gateway/{gateway_token}/{upstream_path}` | public_no_jwt | yes | Compatibility adapter | مسار توافق |
| `api-gateway` | compatibility | `/functions/v1/api-gateway/t/{gateway_token}/{upstream_path}` | public_no_jwt | yes | Compatibility adapter | مسار توافق |
| `marketing-lead-intake` | public | `/functions/v1/marketing-lead-intake` | public_no_jwt | yes | Tenant and role scoped | محدد بالمستأجر والصلاحية |
| `marketing-lead-intake` | public | `/functions/v1/marketing-lead-intake/clients` | public_no_jwt | yes | Tenant and role scoped | محدد بالمستأجر والصلاحية |
| `driver-signup-intake` | public | `/functions/v1/driver-signup-intake` | public_no_jwt | yes | Tenant and role scoped | محدد بالمستأجر والصلاحية |
| `driver-application-documents` | public | `/functions/v1/driver-application-documents` | public_no_jwt | yes | Tenant and role scoped | محدد بالمستأجر والصلاحية |
| `driver-application-status` | public | `/functions/v1/driver-application-status` | public_no_jwt | yes | Tenant and role scoped | محدد بالمستأجر والصلاحية |
| `public-shipment-tracking` | public | `/functions/v1/public-shipment-tracking/{action}` | public_no_jwt | yes | Tenant and role scoped | محدد بالمستأجر والصلاحية |
| `public-shipment-tracking` | public | `/functions/v1/public-shipment-tracking/proof` | public_no_jwt | yes | Tenant and role scoped | محدد بالمستأجر والصلاحية |
| `public-shipment-tracking` | public | `/functions/v1/public-shipment-tracking/proof/file` | public_no_jwt | yes | Tenant and role scoped | محدد بالمستأجر والصلاحية |
| `tenant-signup-intake` | public | `/functions/v1/tenant-signup-intake` | public_no_jwt | yes | Tenant and role scoped | محدد بالمستأجر والصلاحية |

Browser-only and internal routes are omitted from all public artifacts. Their full classification is retained in `config/edge/public-surface-audit.json` for private audit and drift checks.
