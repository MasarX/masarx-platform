# Billing usage and operations

Console V2 reads the caller's organization through authenticated RPCs. A tenant or platform user needs
`usage.read` or `saas_billing.read` for usage and `saas_billing.read` for operations. Cache keys include
user and tenant. No client receives direct access to billing tables.

## Usage

History opens on the History tab. Pass the opaque cursor from `api.saas_usage_history_v1` unchanged to
load older events. The default page is 25 rows, capped at 100. The page ends when `has_more` is false.

`api.saas_usage_projection_v1` defaults to the current UTC calendar month. It groups ledger quantities by
metric and unit from the inclusive start up to the earlier of the observation time and exclusive end.
The estimate multiplies the observed total by the period duration divided by elapsed time. Zero elapsed
time returns no rows. Completed periods show actuals. Windows cannot exceed one calendar month.

## Billing operations

The dashboard uses the latest 50 billing receipts from #3059 and up to 50 recent unresolved collection
records from #3057. Success share counts successful receipts over all sampled runs. Completion delay
measures seconds from the scheduled boundary to successful completion. The dashboard returns the
95th percentile or null when there are no completed successes. Errors expose only valid SQLSTATE codes.

With `saas_billing.write`, a tenant can queue the current retry once both the open invoice and retry are
due. Only retrying records outside grace with an enabled provider and a remaining policy step qualify.
The request preserves the schedule. Only the hourly worker advances attempts and applies grace.
Billing run receipts, including exhausted runs, are read-only.

## Catalog

Metering operations use a composite operation, resource, unit and period key. A tenant override wins
over the system row with a null organization. Only the service role can call the resolver. The ledger
keeps raw quantities regardless of billing configuration. Labels come from unambiguous monthly catalog
rows. Add English and Arabic names and run `npm run lint:billing:catalog` when adding a metered operation.
