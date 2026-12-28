# API Integration

How the frontend communicates with the backend through Supabase RPC, React Query, and server actions.

## Supabase RPC Clients

Two factory functions create Supabase clients depending on the execution context:

| Factory | Context | Location |
|---|---|---|
| `createUiClient()` | Browser (client components) | `packages/api/src/supabase-ui.ts` |
| `createUiServerClient()` | Server (RSC, server actions); wrapped with React `cache()` | `packages/api/src/supabase-ui-server.ts` |

## Typed Client Wrapper

`packages/api/src/ui-client.ts` wraps the raw Supabase client with typed methods:

```ts
const ui = createUiClient();

// List with filters, sort, pagination
await ui.listResource({ resource: "tasks", filters, sort, limit, offset });

// Single record
await ui.getResource({ resource: "tasks", id });

// Mutations
await ui.updateResource({ resource: "tasks", id, patch: { title: "New" } });
await ui.reorderResource({ resource: "tasks", id, position: 3 });

// Workflows
await ui.startWorkflowRun({ templateId, input });
await ui.createWorkflowTemplate({ name, steps });

// Escape hatch for arbitrary RPCs
await ui.rpc("ui_delete_resource_v1", { p_resource: "tasks", p_id: id });
```

### Cursor pagination sort types

Keyset cursors preserve exact `bigint` and `numeric` values as strings. JSON and
JSONB sort columns do not support cursor continuation. JSON sorts fail closed with
`ui_list_resource_v1 sorting is not supported for sort type json`. JSONB keeps
ordinary offset reads working and suppresses `next_cursor`; an explicit JSONB
cursor fails closed with `ui_list_resource_v1 cursor pagination is not supported
for sort type jsonb`. This avoids PostgreSQL `json` comparison errors, JSONB
JSON-null ambiguity, and unsafe JavaScript numeric coercion.

## Dispatcher work queues

Call `api.ui_dispatch_queue_v1` as an authenticated tenant user. Capture one
ISO timestamp with an offset for `p_as_of` and reuse it and the same queue
arguments across the count and pages. Rows reflect current data on each call.

- `pickups_due_today` requires `shipments.read` and the organization's IANA
  `p_time_zone`. The requested start must fall from local midnight inclusive
  to the next local midnight exclusive. Eligible statuses are `pending`,
  `pickup_requested`, `scheduled`, `pickup_scheduled` and `assigned`.
- `late_routes` requires `routes.read` and uses route manifest visibility.
  An unfinished route is late if planned and unstarted past its planned start,
  or in progress past its planned end. Equality at the cutoff is on time.

```ts
const args = { p_queue: "pickups_due_today", p_as_of: asOf, p_time_zone: tenantZone };
const count = await ui.rpc("ui_dispatch_queue_v1", args);
const page = await ui.rpc("ui_dispatch_queue_v1", { ...args, p_limit: 25, p_offset: 25 });
const routes = await ui.rpc("ui_dispatch_queue_v1", { p_queue: "late_routes", p_as_of: asOf });
```

The result is `{ total, items }`. The exact total precedes pagination. The
default limit of zero returns an empty array. Request 1–100 rows with a
zero-based offset (default zero). Items have `id` (shipment or route run),
`tracking_number` (null for routes), `status` and `due_at` (requested start,
planned start or planned end), ordered by `due_at` then `id` ascending.
Treat denial or invalid input as an error, never a zero count.

## COD reconciliation count

Call `api.ui_cod_to_reconcile_count_v1()` with the signed-in session. It returns
an exact integer count of visible COD entries with collected cash or a shortfall.
The count and the list both apply the `cod_entries` registry's `cod.read`
capability, caller scope and row-level policies. Open the corresponding list with
`p_resource: "cod_entries"` and `p_filters: { "needs_reconciliation": true }`
through `api.ui_list_resource_v1`.

## Dashboard work queues

Console, Portal and Console V2 use [one queue reader](../../packages/ui/src/dashboard-work.ts).
The first four allowed queues replace general list totals. Each requires a
visible destination and a readable registry entry for the current scope.
A denied, unavailable or malformed read leaves other counts usable. Only a
successful empty result shows zero.

Links carry the queue name and page offset. The time-sensitive queues also
carry the same UTC cutoff on each page. Each visit checks access again and
resolves the organization’s time zone from the signed-in context. Links
cannot specify a tenant, time zone or database filter. Rows can change
between requests. Only the delivery day and pickup day filters require a
zone before reading. Other lists resolve it when a row has a timestamp.
If the zone is missing or invalid, the list keeps its references and
shows a notice in place of times. Counts independent of the day still work.

- Unassigned shipments use delivery candidates for the organization’s day.
  Open exceptions use the dispatch review list’s base filter.
- Pickups due today and late routes require tenant scope and the
  [dispatch queue RPC](#dispatcher-work-queues) from #2653. Pickup requests
  require shipment access and the pickup destination, including pickup read
  access in Console V2. Route runs retain the caller’s manifest visibility.
  Each list uses the page’s exact total, reference and due time directly.
- Settlements awaiting review are locked batches. COD uses the reconciliation
  subset above. A platform tenant lens requires an organization filter.

## Console V2 settings

Console V2 reads effective settings through `api.resolve_console_settings_v1`.
The RPC binds the context to the signed-in user's organization and checks their
capabilities at the requested scope. Settings administrators use
`settings.read`. Operational pages use the capabilities listed on each category
in `settings_category_registry.console_read_capabilities`. Route-driven
provider account categories are identified by their registered schema.
Client and sender users can use their own scoped capability to read inherited
policy. A sender can also request its parent client. Tenant users can request
sources in their own organization, subject to the capability check. The
account model supports platform, tenant, client and sender users.

The result includes the winning version and scope path. It can inherit
a shared global default. Console policy defaults are registered with active
schemas and versioned settings. Values are screened for secrets before they reach
the browser. Configuration uses the redaction flag to keep a redacted value
out of the change form's starting JSON.

### Organization settings

`/platform/organization-settings` is where an organization sets its own values.
`api.organization_settings_read_v1(categories)` returns the platform default, the
organization's own value and the value in force for each setting that allows the
tenant level. It covers the caller's own organization and needs `settings.read`.
`api.ui_apply_settings_value_v1` saves an own value and
`api.organization_settings_reset_v1` removes it, so the platform default applies
again. Settings that need approval still go through `request_settings_change_v1`.

- New organizations, clients and senders inherit platform settings. Onboarding
  stores only the access policy and what `saas_onboarding_policy` names in
  `include_categories` or `category_value_overrides`. Read the value in force with
  `resolve_settings` or `resolve_settings_row`, never from a tenant row in `settings`.
- `tenant_default_timezone` owns the time zone. Triggers keep
  `organizations.timezone` equal to it.
- `organization_sign_in_policy.allowed_email_domains` limits who can be invited as
  staff. The database refuses other domains on every invite path.
- Name, language, colors and logo are saved by the `organization-profile` function.

## Retry Logic

`createRpc(client)` in `packages/api/src/rpc.ts` wraps every RPC call with automatic retries:

- **Max retries:** 2
- **Backoff:** 150 ms -- 1200 ms with jitter
- **Retriable conditions:** `isRetriableNetworkError` (fetch failures, timeouts) and `isRetriableSupabaseError` (transient Postgres/connection errors), both defined in `packages/api/src/retry.ts`

## React Query

### Provider & Defaults

`packages/ui/src/query-provider.tsx` configures the global `QueryClient`:

| Setting | Value |
|---|---|
| `staleTime` | 30 000 ms |
| `refetchOnWindowFocus` | `false` |
| `retry` | 1 |
| `retryDelay` | Exponential backoff, capped at 3 000 ms |

### Hooks

**`useResourceQuery`** -- paginated list queries (`packages/ui/src/hooks/`):

```ts
const { data, isLoading } = useResourceQuery("tasks", {
  filters: { status: "open" },
  sort: { col: "created_at", dir: "desc" },
  limit: 25,
  offset: 0,
});
```

- Query key: `["resource", resourceKey, { filters, sort, limit, offset }]`
- `staleTime`: 30 s
- `keepPreviousData`: true (smooth pagination)
- Accepts `initialData` for SSR hydration

**`useResourceDetail`** -- single-record queries:

```ts
const { data } = useResourceDetail("tasks", taskId);
```

- Query key: `["resource-detail", resourceKey, detailId]`
- `staleTime`: 30 s

**`useResourceListInvalidate`** -- returns a function that invalidates all list queries for a resource:

```ts
const invalidateTasks = useResourceListInvalidate("tasks");
// After a mutation:
invalidateTasks(); // invalidates ["resource", "tasks"]
```

### Optimistic Updates

`useOptimisticMutation` in `packages/ui/src/optimistic.ts` implements the standard optimistic pattern:

1. **`onMutate`** -- cancels in-flight queries, snapshots current data, applies the optimistic value to the cache.
2. **`onError`** -- reverts the cache to the snapshot.
3. **`onSettled`** -- invalidates affected queries so the server state is fetched.

### Direct Mutations (No Hook)

When a dedicated hook is unnecessary, mutate directly and invalidate manually:

```ts
await ui.updateResource({ resource: "tasks", id, patch });
queryClient.invalidateQueries(["resource", "tasks"]);
```

## Server Actions

Server-side mutations use the `"use server"` directive and return a `{status, message}` object consumed by `useActionState`:

```ts
// Inside a page file, e.g. access-policy-request-page.tsx
"use server";

async function submitRequest(_prev: ActionState, formData: FormData) {
  const ui = createUiServerClient();
  const result = await ui.rpc("ui_create_access_request_v1", {
    p_policy_id: formData.get("policyId"),
  });
  if (result.error) return { status: "error", message: formatUiError(result.error) };
  return { status: "success", message: "Request submitted." };
}
```

## Error Handling

### `formatUiError(error, fallback?)`

Utility in `packages/ui/src/utils.ts` that extracts a user-facing message from various error shapes (Supabase error objects, plain strings, unknown throws). Returns `fallback` when no message can be derived.

### Special Error Detection

| Helper | Detects |
|---|---|
| `isRetriableNetworkError` | Fetch failures, DNS errors, timeouts |
| `isRetriableSupabaseError` | Transient Postgres errors |
| Capability denied detection | Permission / authorization errors |
| Statement timeout (code `57014`) | Long-running query killed by Postgres |

### Error Boundary

The shared `ErrorBoundary` reports render-time exceptions through `reportClientError()`. `RouteErrorPage` reports each error instance once with the boundary context, digest and any request ID extracted from the digest. Route error reports use a generic error name and message. The retry action resets the boundary and refreshes the route.

### Toast Notifications

```ts
const { toast } = useToast();

toast({ tone: "success", message: "Saved." });
toast({ tone: "error",   message: "Something went wrong." });
```

Tones: `neutral` | `success` | `error` | `warning` | `info`. Default auto-dismiss: 5 s.

## UI Event Reporting

`packages/ui/src/reporting.ts` exposes two functions:

| Function | Purpose |
|---|---|
| `reportUiEvent()` | Tracks user actions and feature usage |
| `reportClientError()` | Logs client-side errors (also called by the error boundary) |

Both delegate to a pluggable reporter installed via `setUiReporter(reporter)`, allowing the host app to route events to any analytics or logging backend.
