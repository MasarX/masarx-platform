import { createClient, type SupabaseClient } from "@supabase/supabase-js";

export type MobileStorageAdapter = {
  getItem: (key: string) => Promise<string | null>;
  setItem: (key: string, value: string) => Promise<void>;
  removeItem: (key: string) => Promise<void>;
};

export type MobileTraceContext = {
  isCurrent?: () => boolean;
  correlationId: string;
  traceparent: string;
};

export type MobileRequestFailureContext = {
  method: string;
  url: string;
  status?: number;
  statusText?: string;
  correlationId: string;
  traceparent: string;
  error?: string;
};

export type MobileRequestTraceEvent = MobileTraceContext & {
  phase: "start" | "end" | "error";
  method: string;
  url: string;
  status?: number;
  durationMs?: number | null;
};

type MobileClientParams = {
  supabaseUrl: string;
  supabaseAnonKey: string;
  storage: MobileStorageAdapter;
  schema?: string;
  getTraceContext?: () => MobileTraceContext;
  onRequestFailure?: (context: MobileRequestFailureContext) => void;
  onRequestTrace?: (event: MobileRequestTraceEvent) => void;
  onSessionRevoked?: () => Promise<void> | void;
};

function toHex(n: number) {
  return n.toString(16).padStart(2, "0");
}

function randomHex(length: number) {
  const bytes = new Uint8Array(Math.max(1, Math.ceil(length / 2)));
  const nativeCrypto = globalThis.crypto;

  if (nativeCrypto?.getRandomValues) {
    nativeCrypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) {
      const value = Math.floor(Math.random() * 256);
      bytes[i] = value;
    }
  }

  return Array.from(bytes, toHex).join("").slice(0, length);
}

function createTraceContext(): MobileTraceContext {
  const traceId = randomHex(32);
  const spanId = randomHex(16);
  const correlationId = `${randomHex(8)}-${randomHex(4)}-${randomHex(4)}-${randomHex(4)}-${randomHex(12)}`;
  return { correlationId, traceparent: `00-${traceId}-${spanId}-01` };
}

function normalizeRequestUrl(input: Request | URL | string): string {
  const raw =
    typeof input === "string"
      ? input
      : input instanceof URL
        ? input.toString()
        : typeof input === "object" && input !== null && "url" in input
          ? String((input as { url?: unknown }).url)
          : String(input);

  try {
    const parsed = new URL(raw);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return "[unparseable-url]";
  }
}

function coerceRequestMethod(input: Request | URL | string, init?: RequestInit) {
  if (init?.method) return String(init.method).toUpperCase();
  if (typeof input === "object" && input !== null && "method" in input) {
    return String((input as { method?: unknown }).method || "GET").toUpperCase();
  }
  return "GET";
}

function normalizeFailureError(error: unknown) {
  if (!error) return "unknown failure";
  if (error instanceof Error) return error.message || "request failure";
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

function safeHeaders(input?: HeadersInit) {
  const headers = new Headers();

  if (!input) return headers;

  if (input instanceof Headers) {
    input.forEach((value, key) => {
      headers.set(key, value);
    });
    return headers;
  }

  if (Array.isArray(input)) {
    for (const [key, value] of input) headers.set(key, value);
    return headers;
  }

  for (const [key, value] of Object.entries(input)) {
    if (typeof value === "string") headers.set(key, value);
  }

  return headers;
}

function parseOrigin(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

function createMobileFetch(
  onRequestFailure?: (context: MobileRequestFailureContext) => void,
  getTraceContext: () => MobileTraceContext = createTraceContext,
  onRequestTrace?: (event: MobileRequestTraceEvent) => void,
  onSessionRevoked?: (bearer: string) => void,
  supabaseOrigin: string | null = null
) {
  return async (input: Request | URL | string, init: RequestInit = {}) => {
    const { isCurrent, ...traceContext } = getTraceContext();
    const headers = safeHeaders(init?.headers);
    headers.set("x-correlation-id", traceContext.correlationId);
    headers.set("traceparent", traceContext.traceparent);

    let response: Response;
    const requestUrl = normalizeRequestUrl(input);
    // Observer failures must never replace a transport response or exception.
    const now = () => typeof globalThis.performance?.now === "function" ? globalThis.performance.now() : null;
    const startedAt = now();
    const emit = (phase: MobileRequestTraceEvent["phase"], status?: number) => {
      // Do not create new telemetry merely by delivering buffered telemetry.
      if (requestUrl.replace(/^https?:\/\/[^/]+/, "") === "/rest/v1/rpc/ui_log_events_v1") return;
      try {
        if (isCurrent?.() === false) return;
        onRequestTrace?.({
          ...traceContext, phase, method: coerceRequestMethod(input, init),
          url: (() => {
            try {
              const url = new URL(requestUrl);
              // RPC names are operation descriptors; storage/table paths are data.
              return url.origin + (/^\/rest\/v1\/rpc\/[a-zA-Z0-9_]+$/.test(url.pathname) ? url.pathname : "/[redacted-path]");
            } catch { return "[unparseable-url]"; }
          })(), ...(status === undefined ? {} : { status }),
          ...(phase === "start" ? {} : { durationMs: startedAt === null ? null : Math.max(0, (now() ?? startedAt) - startedAt) }),
        });
      } catch { /* Telemetry is not a transport gate. */ }
    };
    emit("start");

    try {
      response = await fetch(input as RequestInfo, {
        ...init,
        headers,
      });
    } catch (error) {
      emit("error");
      if (onRequestFailure && isCurrent?.() !== false) {
        onRequestFailure({
          method: coerceRequestMethod(input, init),
          url: requestUrl,
          correlationId: traceContext.correlationId,
          traceparent: traceContext.traceparent,
          error: normalizeFailureError(error),
        });
      }
      throw error;
    }

    emit(response.ok ? "end" : "error", response.status);
    if (!response.ok && onRequestFailure && isCurrent?.() !== false) {
      onRequestFailure({
        method: coerceRequestMethod(input, init),
        url: requestUrl,
        status: response.status,
        statusText: response.statusText,
        correlationId: traceContext.correlationId,
        traceparent: traceContext.traceparent,
      });
    }
    if (
      response.status === 401 &&
      onSessionRevoked &&
      supabaseOrigin &&
      requestUrl.startsWith(`${supabaseOrigin}/rest/v1/`)
    ) {
      const body = (await response.clone().json().catch(() => null)) as { code?: unknown } | null;
      if (body && typeof body === "object" && !Array.isArray(body) && body.code === "PT401") {
        const requestBearer = headers.get("authorization");
        if (requestBearer && /^Bearer\s+\S+$/.test(requestBearer)) {
          onSessionRevoked(requestBearer);
        }
      }
    }

    return response;
  };
}

export function createMobileClient(params: MobileClientParams) {
  const supabaseOrigin = parseOrigin(params.supabaseUrl);
  let revokingBearer: string | null = null;
  const client: SupabaseClient<any, any, any, any, any> = createClient(params.supabaseUrl, params.supabaseAnonKey, {
    db: { schema: params.schema ?? "api" },
    auth: {
      storage: params.storage,
      autoRefreshToken: true,
      persistSession: true,
      detectSessionInUrl: false,
    },
    global: {
      // The audit trail names the app from this header.
      headers: { "x-client-info": "fieldops" },
      // The session was ended elsewhere. auth-js would keep it until the access token expires, so sign this device
      // out, unless it has moved on to another session since the request was sent.
      fetch: createMobileFetch(params.onRequestFailure, params.getTraceContext, params.onRequestTrace,
        (bearer) => {
          if (revokingBearer === bearer) return;
          void client.auth.getSession().then(async ({ data }) => {
            const activeToken = data.session?.access_token;
            if (typeof activeToken !== "string" || activeToken.length === 0) return;
            if (bearer !== `Bearer ${activeToken}` || revokingBearer === bearer) return;
            revokingBearer = bearer;
            try {
              await params.onSessionRevoked?.();
            } catch {
              // Always finish local sign-out even if local cleanup partially fails.
            } finally {
              try {
                await client.auth.signOut({ scope: "local" });
              } finally {
                if (revokingBearer === bearer) revokingBearer = null;
              }
            }
          }).catch(() => undefined);
        }, supabaseOrigin),
    },
  });
  return client;
}

export function createSupabaseExecutor(
  client: SupabaseClient<any, any, any, any, any>
) {
  return async (
    rpc: string,
    args: Record<string, unknown>,
    transport: "rpc" | "edge" = "rpc"
  ) => {
    if (transport === "rpc") {
      const result = await client.rpc(rpc as any, args as any);
      if (result.error) {
        const error = result.error;
        // PostgREST wraps rejected fetches; retain transport provenance rather
        // than treating arbitrary database error text as a network failure.
        if (
          result.status === 0 &&
          (error.code ?? "") === "" &&
          (error.hint ?? "") === "" &&
          typeof error.message === "string" &&
          /^(?:(?:TypeError|FetchError|Error):\s*)?(?:failed to fetch|fetch failed|network request failed|networkerror(?: when attempting to fetch resource\.)?)$/i.test(
            error.message.trim(),
          )
        ) {
          const networkError = new TypeError("Failed to fetch RPC.");
          Object.defineProperty(networkError, "cause", { value: error, configurable: true });
          throw networkError;
        }
        throw error;
      }
      const payload = result.data;
      if (payload?.ok === false) {
        const { code, message } = payload.error ?? {};
        throw Object.assign(
          new Error(typeof message === "string" ? message : "Command execution was rejected."),
          { code: typeof code === "string" ? code : "command_rejected" },
        );
      }
      return payload;
    }
    if (transport !== "edge" || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(rpc)) {
      throw new Error("Unsupported outbox transport or Edge function name.");
    }
    const result = await client.functions.invoke(rpc, { body: args });
    if (result.error) {
      // Preserve the shared retry contract without interpreting a product response.
      const error = result.error as Error & { context?: { status?: number }; status?: number };
      if (error.name === "FunctionsFetchError") throw new TypeError("Failed to fetch Edge function.");
      if (error.name === "FunctionsRelayError") error.status = 503;
      else if (typeof error.context?.status === "number") error.status = error.context.status;
      throw error;
    }
    return result.data;
  };
}
