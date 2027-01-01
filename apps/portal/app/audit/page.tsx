import { createServerClient } from "@masarx/auth/server";
import { auditCursor, auditFilters, nextPage } from "./query";
import { portalPage } from "../_kit/portal-page";
import { AuditExplorer, type AuditEvent } from "./_parts/audit-explorer";

type PageProps = {
  searchParams: Record<string, string | string[] | undefined>;
};
const first = (value: string | string[] | undefined) =>
  (Array.isArray(value) ? value[0] : value) ?? "";

export default portalPage<PageProps>(async (_context, { searchParams }) => {
  const filters = auditFilters((key) => first(searchParams[key]));
  const { before_at, before_id } = searchParams;
  const cursor =
    before_at === undefined && before_id === undefined
      ? null
      : auditCursor.safeParse({ created_at: before_at, id: before_id });
  const client = createServerClient({ allowCookieSet: false });
  const [result, options] = await Promise.all([
    client.rpc("ui_portal_client_audit_v1", {
      p_filters: filters,
      p_limit: 100,
      p_cursor: cursor?.data ?? null,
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
      key={JSON.stringify([filters, cursor?.data])}
      rows={Array.isArray(payload.rows) ? payload.rows : []}
      filters={filters}
      options={available}
      nextHref={nextPage(filters, payload.next_cursor)}
      error={Boolean(
        result.error || options.error || (cursor && !cursor.success),
      )}
    />
  );
});
