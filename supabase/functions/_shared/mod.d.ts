export declare function readEnv(primary: string, fallbacks?: string[]): string;
export declare function isEdgeSmokeRequest(req: Request): boolean;
export declare function resolveSupabaseUrl(configuredUrl: string): string;
export declare function databaseErrorCodeForLog(code: unknown): string | null;
export declare function normaliseHeaders(headers: Headers): Record<string, string>;
export declare const SUPABASE_RPC_TIMEOUT_MS: number;
export declare const SUPABASE_STORAGE_TIMEOUT_MS: number;
export declare const fetchSupabase: typeof fetch;
export declare class EdgeRequestTimeout extends Error {
  constructor(timeoutMs: number);
  code: "edge_request_timeout";
}
export declare function withSupabaseQueryDeadline<T>(query: Promise<T> & { cancel(): void }): Promise<T>;
export declare function toResponseBody(response: Response): Promise<unknown>;
export declare function redactLogValue(value: unknown, maxDepth?: number): unknown;
export declare function normalizeUuid(value: unknown): string | null;
export declare function resolveCorrelationId(req?: Request, fallback?: string): string;
export declare function markEdgeResponsePassThrough(response: Response): Response;
export declare function createEdgeResponseContext(
  req: Request,
  options?: { baseHeaders?: HeadersInit },
): {
  correlationId: string;
  requestId: string;
  trace: { traceparent?: string | null; tracestate?: string | null; trace_id?: string | null; span_id?: string | null };
  headers: Headers;
  json: (status: number, body?: unknown) => Response;
  error: (status: number, code: string) => Response;
  empty: (status: number) => Response;
};
export declare function withEdgeResponseContext(
  handler: (req: Request) => Promise<Response> | Response,
  options?: { baseHeaders?: HeadersInit },
): (req: Request) => Promise<Response>;
export declare function createEdgeRateLimiter(options?: {
  limit?: number;
  windowMs?: number;
  maxEntries?: number;
}): {
  check: (req: Request, now?: number) => { allowed: boolean; retryAfterSeconds: number };
  size: () => number;
  reset: () => void;
};
export declare function classifyError(error: unknown): string;
export declare function buildStructuredLogRecord(
  level: "debug" | "info" | "warn" | "error",
  event: string,
  context?: Record<string, unknown>
): Record<string, unknown>;
export declare function logStructured(
  level: "debug" | "info" | "warn" | "error",
  event: string,
  context?: Record<string, unknown>
): Record<string, unknown>;
export type FailureDiagnosticResult<T = unknown> =
  | { persisted: true; data: T | null; db_error_code: null }
  | { persisted: false; data: null; db_error_code: string };
export declare function recordFailureDiagnostic<T = unknown>(params: {
  write: () => PromiseLike<{ data?: T | null; error?: { code?: unknown } | null } | T>;
  recordKind: string;
  correlationId?: string | null;
  traceId?: string | null;
  entityIds?: Record<string, string | null | undefined> | null;
  service?: string;
  level?: "warn" | "error";
  logger?: typeof logStructured;
}): Promise<FailureDiagnosticResult<T>>;
export declare function normalizeHeaderKey(key: string): string;
export declare function extractToken(
  req: Request,
  options?: {
    prefer?: "webhook" | "authorization";
    allowWebhookHeader?: boolean;
    allowAuthorization?: boolean;
    allowQueryParam?: boolean;
  }
): string | null;
/** Reads the body as UTF-8 text. Throws an error with status 413 past maxBytes. */
export declare function readRequestText(req: Request, maxBytes: number): Promise<string>;
/** Throws an error with status 413 when the body is larger than maxBytes. */
export declare function parseRequestBody(
  req: Request,
  options?: { maxBytes?: number },
): Promise<{ raw: string; json: Record<string, unknown> }>;
/** Non-cryptographic defense after native JWT admission. */
export declare function validateInternalEdgeClaims(
  claims: Record<string, unknown>,
  role: string,
  options?: { nowSeconds?: number }
): { ok: true } | { ok: false; status: number; message: string };
/** Extracts a validated client IP literal, preferring single-IP proxy headers and the rightmost X-Forwarded-For entry. */
export declare function readClientIp(req: Request): string;
