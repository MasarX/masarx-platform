# Public API surface classification

> Generated from `config/edge/functions.json`. Run `npm run docs:api:generate` after changing an Edge Function route.

| Edge Function | Surface | Route | Auth | Published | English boundary | الحد العربي |
| --- | --- | --- | --- | --- | --- | --- |
| `api-caller` | compatibility | `/functions/v1/api-caller` | supabase_jwt | yes | Compatibility adapter | مسار توافق |
| `outbound-wake` | internal | `/functions/v1/outbound-wake` | public_no_jwt | no | Platform-only | للمنصة فقط |
| `webhook-receiver` | public | `/functions/v1/webhook-receiver` | public_no_jwt | yes | Tenant and role scoped | محدد بالمستأجر والصلاحية |
| `label-renderer` | internal | `/functions/v1/label-renderer` | supabase_jwt | no | Platform-only | للمنصة فقط |
| `label-designer-assets` | browser-only | `/functions/v1/label-designer-assets` | public_no_jwt | yes | Allowed browser/mobile origin | مصدر متصفح أو تطبيق مسموح |
| `organization-profile` | browser-only | `/functions/v1/organization-profile` | public_no_jwt | yes | Allowed browser/mobile origin | مصدر متصفح أو تطبيق مسموح |
| `support-case-files` | browser-only | `/functions/v1/support-case-files` | public_no_jwt | yes | Allowed browser/mobile origin | مصدر متصفح أو تطبيق مسموح |
| `ui-resource-download` | browser-only | `/functions/v1/ui-resource-download` | public_no_jwt | yes | Allowed browser/mobile origin | مصدر متصفح أو تطبيق مسموح |
| `metrics-echo-test` | internal | `/functions/v1/metrics-echo-test` | supabase_jwt | no | Platform-only | للمنصة فقط |
| `outbound-probe-ack` | internal | `/functions/v1/outbound-probe-ack` | public_no_jwt | no | Platform-only | للمنصة فقط |
| `api-gateway` | compatibility | `/functions/v1/api-gateway` | public_no_jwt | yes | Compatibility adapter | مسار توافق |
| `marketing-lead-intake` | public | `/functions/v1/marketing-lead-intake` | public_no_jwt | yes | Tenant and role scoped | محدد بالمستأجر والصلاحية |
| `driver-signup-intake` | public | `/functions/v1/driver-signup-intake` | public_no_jwt | yes | Tenant and role scoped | محدد بالمستأجر والصلاحية |
| `driver-application-documents` | public | `/functions/v1/driver-application-documents` | public_no_jwt | yes | Tenant and role scoped | محدد بالمستأجر والصلاحية |
| `driver-application-status` | public | `/functions/v1/driver-application-status` | public_no_jwt | yes | Tenant and role scoped | محدد بالمستأجر والصلاحية |
| `marketplace-participant-review` | browser-only | `/functions/v1/marketplace-participant-review` | public_no_jwt | yes | Allowed browser/mobile origin | مصدر متصفح أو تطبيق مسموح |
| `public-shipment-tracking` | public | `/functions/v1/public-shipment-tracking/{action}` | public_no_jwt | yes | Tenant and role scoped | محدد بالمستأجر والصلاحية |
| `resource-import-studio` | browser-only | `/functions/v1/resource-import-studio` | public_no_jwt | yes | Allowed browser/mobile origin | مصدر متصفح أو تطبيق مسموح |
| `tenant-signup-intake` | public | `/functions/v1/tenant-signup-intake` | public_no_jwt | yes | Tenant and role scoped | محدد بالمستأجر والصلاحية |
| `tenant-signup-review` | browser-only | `/functions/v1/tenant-signup-review` | public_no_jwt | yes | Allowed browser/mobile origin | مصدر متصفح أو تطبيق مسموح |
| `fieldops-reassignment-request` | browser-only | `/functions/v1/fieldops-reassignment-request` | public_no_jwt | yes | Allowed browser/mobile origin | مصدر متصفح أو تطبيق مسموح |
| `fieldops-android-integrity-submit` | browser-only | `/functions/v1/fieldops-android-integrity-submit` | public_no_jwt | yes | Allowed browser/mobile origin | مصدر متصفح أو تطبيق مسموح |
| `fieldops-android-integrity-verify` | browser-only | `/functions/v1/fieldops-android-integrity-verify` | public_no_jwt | yes | Allowed browser/mobile origin | مصدر متصفح أو تطبيق مسموح |
| `contactless-pod-intake` | browser-only | `/functions/v1/contactless-pod-intake` | public_no_jwt | yes | Allowed browser/mobile origin | مصدر متصفح أو تطبيق مسموح |
| `tenant-signup-console-request` | browser-only | `/functions/v1/tenant-signup-console-request` | public_no_jwt | yes | Allowed browser/mobile origin | مصدر متصفح أو تطبيق مسموح |
| `tenant-user-invite` | browser-only | `/functions/v1/tenant-user-invite` | public_no_jwt | yes | Allowed browser/mobile origin | مصدر متصفح أو تطبيق مسموح |
| `user-password-reset` | browser-only | `/functions/v1/user-password-reset` | public_no_jwt | yes | Allowed browser/mobile origin | مصدر متصفح أو تطبيق مسموح |
| `integration-plugin-studio` | browser-only | `/functions/v1/integration-plugin-studio` | supabase_jwt | yes | Allowed browser/mobile origin | مصدر متصفح أو تطبيق مسموح |
| `integration-connection-oauth` | browser-only | `/functions/v1/integration-connection-oauth` | supabase_jwt | yes | Allowed browser/mobile origin | مصدر متصفح أو تطبيق مسموح |

Internal routes are deliberately excluded from `openapi.json`. A route may be published without being anonymous because its Edge Function and downstream RLS still enforce authorization.
