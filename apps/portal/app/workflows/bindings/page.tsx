import { createServerClient } from "@masarx/auth/server";
import { portalPage } from "../../_kit/portal-page";
import { BindingList, type BindingData } from "../_parts/binding-list";

type PageProps = { searchParams: Record<string, string | string[] | undefined> };

const first = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value) || null;
const rows = (value: unknown) =>
  Array.isArray(value) ? value.filter((row): row is Record<string, unknown> => Boolean(row) && typeof row === "object") : [];

export default portalPage<PageProps>(async ({ me }, { searchParams }) => {
  const own = me?.access_scope;
  const asked = first(searchParams.scope_type) ?? own?.scope_type ?? null;
  // Platform staff see the defaults everyone inherits; the read calls that level "global".
  const scopeType = asked === "platform" ? "global" : asked;
  const scopeId = first(searchParams.scope_id) ?? own?.scope_id ?? null;
  const client = createServerClient({ allowCookieSet: false });
  const [bindings, events] = await Promise.all([
    client.rpc("ui_list_workflow_bindings_v1", { p_scope_type: scopeType, p_scope_id: scopeId }),
    client.from("workflow_business_action_inventory_v1").select("binding_key, configurability_status, registered_stage_count").order("binding_key"),
  ]);
  const result = (bindings.data ?? {}) as Record<string, unknown>;
  const data: BindingData = {
    scopeType,
    // An organization has no scope id of its own here; the read answers with the one it resolved.
    scopeId: scopeId ?? (scopeType === "tenant" && typeof result.scope_id === "string" ? result.scope_id : null),
    scopeName: scopeType === own?.scope_type && scopeId === (own?.scope_id ?? null) ? (own?.scope_label ?? me?.org?.name ?? null) : null,
    bindings: bindings.error ? null : rows(result.items),
    events: rows(events.data),
    bindingsError: bindings.error ? { message: bindings.error.message, code: bindings.error.code } : null,
  };
  return <BindingList data={data} />;
});
