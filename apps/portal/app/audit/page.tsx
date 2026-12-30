import { createServerClient } from "@masarx/auth/server";
import { portalPage } from "../_kit/portal-page";
import { AuditExplorer, type AuditEvent } from "./_parts/audit-explorer";

type PageProps = {
  searchParams: Record<string, string | string[] | undefined>;
};
const first = (value: string | string[] | undefined) =>
  (Array.isArray(value) ? value[0] : value) ?? "";

export default portalPage<PageProps>(async (_context, { searchParams }) => {
  const filters = Object.fromEntries(
    [
      "q",
      "category",
      "action",
      "outcome",
      "resource_type",
      "correlation_id",
      "from",
      "to",
    ]
      .map((key) => [key, first(searchParams[key]).trim()])
      .filter(([, value]) => value),
  );
  const client = createServerClient({ allowCookieSet: false });
  const [result, options] = await Promise.all([
    client.rpc("ui_portal_client_audit_v1", {
      p_filters: filters,
      p_limit: 100,
      p_cursor: null,
    }),
    client.rpc("ui_portal_client_audit_options_v1"),
  ]);
  const payload = (result.data ?? {}) as {
    rows?: AuditEvent[];
    next_cursor?: unknown;
  };
  const available = (options.data ?? {}) as {
    categories?: string[];
    actions?: string[];
    resource_types?: string[];
  };
  return (
    <AuditExplorer
      rows={Array.isArray(payload.rows) ? payload.rows : []}
      filters={filters}
      options={available}
      error={result.error?.message ?? options.error?.message ?? null}
    />
  );
});
