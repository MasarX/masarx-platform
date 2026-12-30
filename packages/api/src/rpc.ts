import type { SupabaseClient } from "@supabase/supabase-js";
import { isRetriableNetworkError, isRetriableSupabaseError, isTokenTooNewError } from "./retry";

type RpcArgs = Record<string, unknown> | undefined;

export type RpcRequestOptions = {
  retries?: 0;
  reportUnconfirmed?: true;
  signal?: AbortSignal;
  timeoutMs?: number;
};

type UiLookupValue = {
  value: string;
  label: string;
  description?: string | null;
  sort_order?: number | null;
  is_default?: boolean | null;
  metadata?: Record<string, unknown> | null;
};

export async function listUiLookupValues(rpc: ReturnType<typeof createRpc>, category: string) {
  return (await rpc<UiLookupValue[] | null>("list_lookup_values_v1", { p_category: category })) ?? [];
}

/**
 * The value in force for one settings category in the signed-in organization; null when nothing is set.
 * The server resolves it and refuses people whose role may not read that category.
 */
export async function readUiSettingValue(rpc: ReturnType<typeof createRpc>, category: string) {
  const rows = await rpc<{ value: unknown }[] | null>("resolve_console_settings_v1", { p_category: category, p_context: {} });
  const value = rows?.[0]?.value;
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

const DEFAULT_RPC_RETRIES = 2;
const TOKEN_TOO_NEW_RETRIES = 2;
const DEFAULT_RPC_MIN_DELAY_MS = 150;
const DEFAULT_RPC_MAX_DELAY_MS = 1200;

const resolveNumberEnv = (value: string | undefined, fallback: number) => {
  if (!value) return fallback;
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return parsed;
};

const resolveRpcRetries = () =>
  resolveNumberEnv(process.env.MASARX_RPC_RETRIES, DEFAULT_RPC_RETRIES);
const resolveRpcMinDelayMs = () =>
  resolveNumberEnv(process.env.MASARX_RPC_RETRY_MIN_DELAY_MS, DEFAULT_RPC_MIN_DELAY_MS);
const resolveRpcMaxDelayMs = () =>
  resolveNumberEnv(process.env.MASARX_RPC_RETRY_MAX_DELAY_MS, DEFAULT_RPC_MAX_DELAY_MS);

const throwIfAborted = (signal?: AbortSignal) => {
  if (!signal?.aborted) return;
  if (typeof signal.throwIfAborted === "function") {
    signal.throwIfAborted();
    return;
  }
  const error = new Error("RPC request aborted.");
  error.name = "AbortError";
  throw error;
};

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    throwIfAborted(signal);
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      try {
        throwIfAborted(signal);
      } catch (error) {
        reject(error);
      }
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });

function createRequestSignal(options: RpcRequestOptions | undefined) {
  const timeoutMs = options?.timeoutMs;
  if (!options?.signal && timeoutMs == null) return { signal: undefined, cleanup: () => {} };
  if (typeof AbortController !== "function") {
    return { signal: options?.signal, cleanup: () => {} };
  }

  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const abort = () => controller.abort(options?.signal?.reason);
  if (options?.signal) {
    if (options.signal.aborted) abort();
    else options.signal.addEventListener("abort", abort, { once: true });
  }
  if (timeoutMs != null) {
    timer = setTimeout(() => {
      const error = new Error("RPC request timed out");
      error.name = "TimeoutError";
      controller.abort(error);
    }, timeoutMs);
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      if (timer) clearTimeout(timer);
      options?.signal?.removeEventListener("abort", abort);
    },
  };
}

function resolveRetryDelayMs(attempt: number) {
  const minDelay = Math.max(0, resolveRpcMinDelayMs());
  const maxDelay = Math.max(minDelay, resolveRpcMaxDelayMs());
  const base = Math.min(maxDelay, minDelay * Math.pow(2, attempt));
  const jitter = Math.round(base * (0.2 * Math.random()));
  return Math.min(maxDelay, base + jitter);
}

export function createRpc(client: SupabaseClient) {
  return async function rpc<T>(fn: string, args?: RpcArgs, options?: RpcRequestOptions) {
    const retries = options?.retries === 0 || options?.reportUnconfirmed ? 0 : Math.max(0, resolveRpcRetries());
    const requestSignal = createRequestSignal(options);

    try {
      for (let attempt = 0; attempt <= retries; attempt += 1) {
        try {
          throwIfAborted(requestSignal.signal);
          const call = (): Promise<{ data: unknown; error: unknown }> => {
            const request = client.rpc(fn, args);
            const bound = requestSignal.signal && typeof (request as { abortSignal?: unknown }).abortSignal === "function"
              ? (request as { abortSignal: (signal: AbortSignal) => unknown }).abortSignal(requestSignal.signal)
              : request;
            return Promise.resolve(bound as PromiseLike<{ data: unknown; error: unknown }>);
          };
          let { data, error } = await call();
          // Refused before it ran, so writes, which are otherwise never repeated, repeat too.
          for (let refusal = 0; refusal < TOKEN_TOO_NEW_RETRIES && isTokenTooNewError(error); refusal += 1) {
            await sleep(resolveRetryDelayMs(refusal), requestSignal.signal);
            ({ data, error } = await call());
          }
          if (error) {
            if (attempt < retries && isRetriableSupabaseError(error)) {
              await sleep(resolveRetryDelayMs(attempt), requestSignal.signal);
              continue;
            }
            throw error;
          }
          return data as T;
        } catch (error) {
          throwIfAborted(requestSignal.signal);
          // Supabase can return a fetch failure as a plain PostgREST error object.
          const message = error && typeof error === "object" && "message" in error && typeof error.message === "string"
            ? error.message : "";
          if (options?.reportUnconfirmed && (isRetriableNetworkError(error) || isRetriableSupabaseError(error)
            || isRetriableNetworkError(new TypeError(message)))) {
            throw Object.assign(new Error("Request outcome is unconfirmed. Reload before retrying.", { cause: error }), {
              code: "rpc_outcome_unconfirmed",
            });
          }
          if (attempt < retries && isRetriableNetworkError(error)) {
            await sleep(resolveRetryDelayMs(attempt), requestSignal.signal);
            continue;
          }
          throw error;
        }
      }
    } finally {
      requestSignal.cleanup();
    }

    throw new Error(`RPC ${fn} failed after ${retries + 1} attempts.`);
  };
}
