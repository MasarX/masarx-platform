import { createSupabaseExecutor, type createMobileClient } from "@masarx/auth/mobile";
import type { createOutbox, OutboxEntry, RpcExecutor } from "@masarx/mobile-core";
import { boundedCompletionRead, completionScopeFromMe } from "./mobile-completion-readback-storage";

export const ROUTE_DEPARTURE_RPC = "ui_confirm_route_run_departure_v1";
type ActorScope = { actor: string; scope: string };
export type RouteDepartureInput = {
  routeRunId: string;
  routeStopId?: string | null;
  taskId?: string | null;
  opsSessionId?: string | null;
};
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid departure request.");
  return value as Record<string, unknown>;
}
function exactKeys(value: Record<string, unknown>, keys: string[]) {
  if (Object.keys(value).length !== keys.length || keys.some(key => !Object.hasOwn(value, key)))
    throw new Error("Invalid departure request fields.");
}
function actorScope(value: unknown): ActorScope {
  const context = record(value);
  exactKeys(context, ["actor", "scope"]);
  if (typeof context.actor !== "string" || !uuid.test(context.actor) || typeof context.scope !== "string")
    throw new Error("Departure requires an authenticated scope.");
  let parts: unknown;
  try { parts = JSON.parse(context.scope); } catch { throw new Error("Invalid departure scope."); }
  if (!Array.isArray(parts) || parts.length !== 3 || typeof parts[0] !== "string" || !uuid.test(parts[0]) ||
      typeof parts[1] !== "string" || !parts[1].trim() ||
      !(parts[2] === null || typeof parts[2] === "string" && uuid.test(parts[2])))
    throw new Error("Invalid departure scope.");
  return { actor: context.actor, scope: context.scope };
}
export function routeDepartureQueueId(context: ActorScope, routeRunId: string) {
  actorScope(context);
  if (!uuid.test(routeRunId)) throw new Error("Invalid departure route.");
  return "fieldops:departure:v1:" + JSON.stringify([context.actor, context.scope, routeRunId]);
}
function departureInput(value: unknown) {
  const input = record(value);
  exactKeys(input, ["route_run_id", "route_stop_id", "task_id", "ops_session_id"]);
  if (typeof input.route_run_id !== "string" || !uuid.test(input.route_run_id) ||
      ["route_stop_id", "task_id", "ops_session_id"].some(key =>
        !(input[key] === null || typeof input[key] === "string" && uuid.test(input[key] as string))))
    throw new Error("Invalid departure lineage.");
  return input;
}
function departureArgs(value: unknown, allowOwnerScopedV2 = false): { context: ActorScope | null; input: Record<string, unknown> } {
  const args = record(value);
  if (allowOwnerScopedV2 && !Object.hasOwn(args, "fieldops_departure_context")) {
    exactKeys(args, ["p_input"]);
    return { context: null, input: departureInput(args.p_input) };
  }
  exactKeys(args, ["p_input", "fieldops_departure_context"]);
  const context = actorScope(args.fieldops_departure_context);
  return { context, input: departureInput(args.p_input) };
}
export async function enqueueRouteDeparture(
  outbox: Pick<ReturnType<typeof createOutbox>, "enqueue">,
  context: ActorScope, input: RouteDepartureInput, actionLabel: string,
) {
  const args = {
    p_input: { route_run_id: input.routeRunId, route_stop_id: input.routeStopId ?? null,
      task_id: input.taskId ?? null, ops_session_id: input.opsSessionId ?? null },
    fieldops_departure_context: context,
  };
  departureArgs(args);
  const id = routeDepartureQueueId(context, input.routeRunId);
  // Both stores insert-if-absent: double taps and restarted callers retain the same intent.
  const entry = await outbox.enqueue({ id, rpc: ROUTE_DEPARTURE_RPC, transport: "rpc", args,
    display: { actionLabel, targetLabel: input.routeRunId } });
  const saved = departureArgs(entry.args);
  if (entry.rpc !== ROUTE_DEPARTURE_RPC || (entry.transport ?? "rpc") !== "rpc" ||
      entry.id !== id || saved.context?.actor !== context.actor || saved.context?.scope !== context.scope ||
      Object.keys(args.p_input).some(key => saved.input[key] !== args.p_input[key as keyof typeof args.p_input]))
    throw new Error("A different departure request is already retained. Review Outbox before retrying.");
  return entry;
}
export function routeDepartureRequestState(entry: OutboxEntry | null | undefined) {
  return !entry ? "none" : entry.status === "dead" ? "blocked" : "pending";
}
const REVOKED_SESSION_AUTH_CODES = new Set([
  "pt401",
  "session_not_found",
  "session_expired",
  "session_revoked",
  "refresh_token_not_found",
  "refresh_token_already_used",
]);

function asRevokedSessionError(error: unknown): unknown {
  if (!error || typeof error !== "object") return error;
  const code = (error as { code?: unknown }).code;
  if (typeof code !== "string" || !REVOKED_SESSION_AUTH_CODES.has(code.trim().toLowerCase())) {
    return error;
  }
  if (code === "PT401") return error;
  const message = error instanceof Error
    ? error.message
    : typeof (error as { message?: unknown }).message === "string"
      ? (error as { message: string }).message
      : "Auth session revoked";
  return Object.assign(new Error(message), { code: "PT401", status: 401, cause: error });
}

function isAuthSessionMissing(error: unknown): boolean {
  return Boolean(
    error &&
      typeof error === "object" &&
      (error as { name?: unknown }).name === "AuthSessionMissingError",
  );
}

const POSTGREST_TRANSPORT_FAILURE =
  /^(?:(?:TypeError|FetchError|Error):\s*)?(?:failed to fetch|fetch failed|network request failed|networkerror(?: when attempting to fetch resource\.)?)$/i;

function isPostgrestTransportFailure(result: unknown): boolean {
  if (!result || typeof result !== "object") return false;
  const response = result as { status?: unknown; error?: unknown };
  if (response.status !== 0 || !response.error || typeof response.error !== "object") return false;
  const err = response.error as { code?: unknown; hint?: unknown; message?: unknown };
  return (
    (err.code === "" || err.code === undefined) &&
    (err.hint === "" || err.hint === undefined) &&
    typeof err.message === "string" &&
    POSTGREST_TRANSPORT_FAILURE.test(err.message.trim())
  );
}

export function createRouteDepartureExecutor(
  client: ReturnType<typeof createMobileClient>, execute: RpcExecutor,
  executeBound: (executor: RpcExecutor, args: Record<string, unknown>) => Promise<unknown> =
    (executor, args) => executor(ROUTE_DEPARTURE_RPC, args, "rpc"),
  options: { ownerUserId?: string | null } = {},
): RpcExecutor {
  const validOwnerUserId =
    typeof options.ownerUserId === "string" && uuid.test(options.ownerUserId)
      ? options.ownerUserId
      : null;
  return async (rpc, args, transport = "rpc") => {
    if (rpc !== ROUTE_DEPARTURE_RPC) return execute(rpc, args, transport);
    if (transport !== "rpc") throw new Error("Departure requires canonical RPC transport.");
    const { context, input } = departureArgs(args, validOwnerUserId !== null);
    const sessionResult = await boundedCompletionRead(() => client.auth.getSession());
    if (sessionResult.error) throw asRevokedSessionError(sessionResult.error);
    const session = sessionResult.data.session;
    const expectedActor = context?.actor ?? validOwnerUserId;
    if (!expectedActor || session?.user.id !== expectedActor || !session.access_token)
      throw new Error("Departure session is unavailable.");
    const token = session.access_token;
    // Check scope via PostgREST before GoTrue getUser() so a server-revoked session raises PT401
    // (requeuing the departure instead of marking it dead) and triggers revocation cleanup.
    // Both reads and mutation reuse genuine transport-error classification under the verified token.
    const bound = (signal?: AbortSignal): RpcExecutor =>
      createSupabaseExecutor({
        rpc: async (name: string, payload: Record<string, unknown>) => {
          const request = client.schema("api").rpc(name, payload).setHeader("Authorization", `Bearer ${token}`);
          const result = await (signal ? request.abortSignal(signal) : request);
          if (isPostgrestTransportFailure(result)) {
            const networkError = new TypeError("Failed to fetch RPC.");
            Object.defineProperty(networkError, "cause", {
              value: (result as { error?: unknown }).error,
              configurable: true,
            });
            throw networkError;
          }
          return result;
        },
      } as unknown as ReturnType<typeof createMobileClient>);
    const me = await boundedCompletionRead(signal => bound(signal)("ui_me_v1", {}, "rpc"));
    const verified = completionScopeFromMe(me, expectedActor);
    if (!verified || (context !== null && verified.scope !== context.scope))
      throw new Error("Departure scope changed.");
    const user = await boundedCompletionRead(() => client.auth.getUser());
    if (user.error) {
      const normalized = asRevokedSessionError(user.error);
      if (normalized !== user.error) throw normalized;
      if (isAuthSessionMissing(user.error)) {
        // auth-js turns GoTrue's 403 session_not_found into AuthSessionMissingError and clears
        // the local session. Only treat that as PT401 when the session we just held is now gone.
        const after = await boundedCompletionRead(() => client.auth.getSession()).catch(() => null);
        if (after && !after.error && after.data.session === null) {
          throw Object.assign(new Error("Auth session revoked"), {
            code: "PT401",
            status: 401,
            cause: user.error,
          });
        }
      }
      throw user.error;
    }
    if (user.data.user?.id !== expectedActor) throw new Error("Departure account changed.");
    const current = await boundedCompletionRead(() => client.auth.getSession());
    if (current.error) throw asRevokedSessionError(current.error);
    if (current.data.session?.user.id !== expectedActor || current.data.session.access_token !== token)
      throw new Error("Departure session changed before dispatch.");
    return executeBound(bound(), { p_input: input });
  };
}
