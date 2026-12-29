import { hasCapability, resolveCapabilitySet } from "./capabilities";

type CapabilityContext = {
  me?: {
    capabilities?: unknown;
  } | null;
} | null;

/**
 * Keep capability probes inside the app's native scope whenever the fixture has one.
 * Portal fixtures may also contain operator accounts as a compatibility fallback, but
 * those accounts can authenticate while resolving a different Portal surface. Falling
 * back is safe only when no app-scoped fixture exists at all.
 */
export function resolveCapabilityCandidates<
  TUser extends { scope_type?: string | null },
>(params: {
  users: TUser[];
  scopeTypes: string[];
  fallbackUsers?: TUser[];
}) {
  const scoped = params.users.filter((user) =>
    params.scopeTypes.includes(user.scope_type ?? ""),
  );
  return scoped.length > 0 ? scoped : params.fallbackUsers ?? [];
}

const DEFAULT_LOOKUP_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_CONCURRENT_LOOKUPS = 3;

class CapabilityLookupTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Capability fixture lookup timed out after ${timeoutMs}ms.`);
    this.name = "CapabilityLookupTimeoutError";
  }
}

type CapabilityLookupHandle<TContext> = {
  promise: Promise<TContext>;
  cancel: () => void;
};

function hasRequestedCapability<TContext extends CapabilityContext>(
  context: TContext,
  capability: string,
) {
  const capabilities = Array.isArray(context?.me?.capabilities)
    ? context.me.capabilities
    : [];
  return hasCapability(resolveCapabilitySet(capabilities), capability);
}

function resolveLookupTimeoutMs(value: number | undefined) {
  if (Number.isFinite(value) && value !== undefined && value > 0) return value;
  const configured = Number.parseInt(
    String(process.env.E2E_CAPABILITY_LOOKUP_TIMEOUT_MS ?? ""),
    10,
  );
  return Number.isFinite(configured) && configured > 0
    ? configured
    : DEFAULT_LOOKUP_TIMEOUT_MS;
}

function resolveMaxConcurrentLookups(value: number | undefined, total: number) {
  if (Number.isFinite(value) && value !== undefined && value > 0) {
    return Math.min(Math.floor(value), total);
  }
  const configured = Number.parseInt(
    String(process.env.E2E_CAPABILITY_LOOKUP_CONCURRENCY ?? ""),
    10,
  );
  return Math.min(
    Number.isFinite(configured) && configured > 0
      ? configured
      : DEFAULT_MAX_CONCURRENT_LOOKUPS,
    total,
  );
}

function fetchContextWithTimeout<TUser, TContext>(
  user: TUser,
  fetchContext: (user: TUser, signal: AbortSignal) => Promise<TContext>,
  timeoutMs: number,
): CapabilityLookupHandle<TContext> {
  let cancel = () => {};
  const promise = new Promise<TContext>((resolve, reject) => {
    const controller = new AbortController();
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    let finished = false;
    const handleTimeout = () => {
      if (finished) return;
      finished = true;
      controller.abort();
      reject(new CapabilityLookupTimeoutError(timeoutMs));
    };
    timeoutSignal.addEventListener("abort", handleTimeout, { once: true });
    cancel = () => {
      if (finished) return;
      finished = true;
      timeoutSignal.removeEventListener("abort", handleTimeout);
      controller.abort();
      reject(new Error("Capability fixture lookup cancelled after a match."));
    };
    Promise.resolve()
      .then(() => fetchContext(user, controller.signal))
      .then(
        (context) => {
          if (finished) return;
          finished = true;
          timeoutSignal.removeEventListener("abort", handleTimeout);
          resolve(context);
        },
        (error: unknown) => {
          if (finished) return;
          finished = true;
          timeoutSignal.removeEventListener("abort", handleTimeout);
          reject(error);
        },
      );
  });
  return { promise, cancel };
}

/**
 * Resolves the first user with the requested capability without serially probing every fixture.
 *
 * Lookups run in a small bounded pool. Positive-capability lookups preserve fixture order so the
 * first eligible role remains authoritative. Negative-capability lookups return the first confirmed
 * denial because any user without the capability satisfies that contract. Both paths cancel
 * unused probes so disposable Supabase auth is not saturated by every fixture role at once.
 */
export async function resolveUserByCapability<
  TUser,
  TContext extends CapabilityContext,
>(params: {
  users: TUser[];
  capability: string;
  wantsCapability: boolean;
  fetchContext: (user: TUser, signal: AbortSignal) => Promise<TContext>;
  lookupTimeoutMs?: number;
  maxConcurrent?: number;
}) {
  if (params.users.length === 0) return null;
  const lookupTimeoutMs = resolveLookupTimeoutMs(params.lookupTimeoutMs);
  const maxConcurrent = resolveMaxConcurrentLookups(
    params.maxConcurrent,
    params.users.length,
  );

  type Result =
    | { user: TUser; ok: true; context: TContext }
    | { user: TUser; ok: false; error: unknown };
  const results: Array<Result | undefined> = [];
  let nextIndex = 0;
  let firstError: unknown;

  return new Promise<{ user: TUser; context: TContext } | null>(
    (resolve, reject) => {
      let settled = false;
      let nextToStart = 0;
      let active = 0;
      const pendingLookups = new Set<() => void>();
      const cancelPendingLookups = () => {
        for (const cancel of pendingLookups) cancel();
        pendingLookups.clear();
      };
      const inspect = () => {
        while (!settled && results[nextIndex]) {
          const result = results[nextIndex]!;
          nextIndex += 1;
          if (result.ok === false) {
            if (!(result.error instanceof CapabilityLookupTimeoutError)) {
              firstError ??= result.error;
            }
            continue;
          }
          const capabilityAllowed = hasRequestedCapability(
            result.context,
            params.capability,
          );
          if (capabilityAllowed === params.wantsCapability) {
            settled = true;
            cancelPendingLookups();
            resolve({ user: result.user, context: result.context });
            return;
          }
        }
        if (nextIndex !== params.users.length) return;
        settled = true;
        cancelPendingLookups();
        if (firstError !== undefined) {
          reject(firstError);
          return;
        }
        resolve(null);
      };

      const startAvailableLookups = () => {
        while (
          !settled &&
          active < maxConcurrent &&
          nextToStart < params.users.length
        ) {
          const index = nextToStart++;
          const user = params.users[index]!;
          active += 1;
          const lookup = fetchContextWithTimeout(
            user,
            params.fetchContext,
            lookupTimeoutMs,
          );
          pendingLookups.add(lookup.cancel);
          lookup.promise.then(
            (context) => {
              pendingLookups.delete(lookup.cancel);
              active -= 1;
              const result = { user, ok: true as const, context };
              results[index] = result;
              // A negative-capability lookup only needs one confirmed denial. Waiting for
              // earlier ordered probes defeats the purpose of the bounded pool when those
              // probes are slow or unavailable, and keeps the caller from reaching its UI
              // assertion before the test budget expires.
              if (
                !settled &&
                !params.wantsCapability &&
                !hasRequestedCapability(context, params.capability)
              ) {
                settled = true;
                cancelPendingLookups();
                resolve({ user, context });
                return;
              }
              inspect();
              startAvailableLookups();
            },
            (error: unknown) => {
              pendingLookups.delete(lookup.cancel);
              active -= 1;
              results[index] = { user, ok: false, error };
              inspect();
              startAvailableLookups();
            },
          );
        }
      };

      startAvailableLookups();
    },
  );
}
