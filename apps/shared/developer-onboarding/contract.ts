export type Scope = { p_org: string; p_client: string | null };
export type Rpc = (name: string, args: Record<string, unknown>) => Promise<unknown>;
export type EventSchema = {
  event_key: string;
  version: number;
  title_en: string;
  title_ar: string;
};
type RecordName = { id: string; name: string };
export type Setup = {
  plugins: RecordName[] | null;
  connections: (RecordName & { auth_type: string })[] | null;
  events: EventSchema[] | null;
  more: boolean;
  canTest: boolean;
  canCreate: boolean;
};

export async function loadSetup(rpc: Rpc, scope: Scope, page: number) {
  const data = (await rpc("developer_onboarding_v1", {
    ...scope,
    p_page: page,
  })) as Setup;
  const named = (row: RecordName) => typeof row?.id === "string" && row.id && typeof row.name === "string";
  if (
    !data ||
    ![data.plugins, data.connections, data.events].every((v) => v === null || Array.isArray(v)) ||
    data.plugins?.some((row) => !named(row)) ||
    data.connections?.some((row) => !named(row) || typeof row.auth_type !== "string") ||
    data.events?.some(
      (row) =>
        typeof row?.event_key !== "string" ||
        !Number.isInteger(row.version) ||
        typeof row.title_en !== "string" ||
        typeof row.title_ar !== "string",
    ) ||
    (scope.p_client !== null && data.plugins !== null) ||
    ![data.canTest, data.canCreate, data.more].every((v) => typeof v === "boolean")
  )
    throw new Error("invalid_onboarding_response");
  return data;
}

export async function approvedScopes(rpc: Rpc, id: string) {
  const result = (await rpc("integration_connection_oauth_context_v1", {
    p_connection_id: id,
  })) as {
    configured: boolean;
    connection_id: string;
    provider_binding?: { scopes: unknown };
  };
  if (result.configured === false) return null;
  const scopes = result.provider_binding?.scopes;
  if (
    result.configured !== true ||
    result.connection_id !== id ||
    !Array.isArray(scopes) ||
    !scopes.every((value) => typeof value === "string" && value.trim())
  )
    throw new Error("invalid_binding");
  return scopes as string[];
}

export async function checkCredentials(rpc: Rpc, id: string) {
  const result = (await rpc("integration_connection_test_v1", {
    p_connection_id: id,
  })) as Record<string, unknown>;
  if (
    result.ok !== true ||
    result.connection_id !== id ||
    result.status !== "ready" ||
    result.test_kind !== "credential_presence" ||
    typeof result.credential_generation !== "number" ||
    result.last_tested_credential_generation !== result.credential_generation
  )
    throw new Error("unconfirmed_credentials");
}

const sandboxRequest = (id: string) => ({
  name: "test_integration_plugin_v1",
  args: { p_args: { plugin_id: id, payload: {} } },
});

export async function sandboxTest(rpc: Rpc, scope: Scope, id: string) {
  if (scope.p_client || !id) throw new Error("invalid_sandbox_scope");
  const { name, args } = sandboxRequest(id);
  const result = (await rpc(name, args)) as Record<string, unknown>;
  if (
    result.ok !== true ||
    result.plugin_id !== id ||
    !result.validation_run_id ||
    !result.plugin_version_id ||
    typeof result.correlation_id !== "string" ||
    !result.correlation_id ||
    !Array.isArray(result.steps) ||
    !result.steps.length ||
    !result.steps.every((step) => step?.ok === true)
  )
    throw new Error("sandbox_failed");
  const run = (await rpc("ui_get_resource_v1", {
    p_resource: "integration_plugin_validation_runs",
    p_id: result.validation_run_id,
  })) as Record<string, unknown>;
  const saved = run.result_payload as {
    plugin_id: string;
    steps: { ok: boolean; name: string }[];
  };
  if (
    saved?.plugin_id !== id ||
    !Array.isArray(saved.steps) ||
    saved.steps.length !== result.steps.length ||
    !saved.steps.every(
      (step, i) =>
        step.ok === true && step.name && step.name === (result.steps as { name: string }[])[i]?.name,
    ) ||
    run.id !== result.validation_run_id ||
    run.organization_id !== scope.p_org ||
    run.run_type !== "test" ||
    run.plugin_version_id !== result.plugin_version_id ||
    run.correlation_id !== result.correlation_id ||
    run.sandbox_mode !== true ||
    run.status !== "succeeded"
  )
    throw new Error("sandbox_unconfirmed");
  return result.correlation_id;
}

export async function subscribe(rpc: Rpc, scope: Scope, entry: FormData, event: EventSchema) {
  const target = scope.p_client || String(entry.get("client") ?? "").trim();
  const url = new URL(String(entry.get("url")));
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash)
    throw new Error("invalid_endpoint");
  const response = (await rpc("developer_subscribe_v1", {
    ...scope,
    p_target: target,
    p_name: entry.get("name"),
    p_url: url.href,
    p_event: event.event_key,
    p_version: event.version,
  })) as Record<string, unknown>;
  if (
    !response.destination ||
    !response.subscription ||
    response.client !== target ||
    response.event !== event.event_key ||
    response.version !== event.version
  )
    throw new Error("subscription_unconfirmed");
}

export function samples(scope: Scope, pluginId?: string) {
  const { name, args } = pluginId ? sandboxRequest(pluginId) : { name: "developer_scope_v1", args: scope };
  const path = "/rest/v1/rpc/" + name;
  const body = JSON.stringify(args);
  return {
    cURL: [
      'curl --fail-with-body "$SUPABASE_URL' + path + '"',
      '-H "apikey: $SUPABASE_PUBLISHABLE_KEY"',
      '-H "Authorization: Bearer $USER_ACCESS_TOKEN"',
      '-H "Content-Profile: api" -H "Content-Type: application/json"',
      "--data '" + body.replaceAll("'", "'\\''") + "'",
    ].join(" \\\n  "),
    TypeScript: `const { data, error } = await supabase.schema("api")
  .rpc("${name}", ${body});
if (error) throw error;`,
  };
}
