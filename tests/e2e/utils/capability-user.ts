import { hasCapability, resolveCapabilitySet } from "./capabilities";

type CapabilityContext = {
  me?: {
    capabilities?: unknown;
  } | null;
} | null;

/**
 * Resolves the first user with the requested capability without serially probing every fixture.
 *
 * Lookups start together, but fixture order remains authoritative. Once every earlier lookup has
 * settled, a matching user can be returned without waiting for later roles. This matters for
 * disposable browser fixtures because a later role may be slow or unavailable while an earlier
 * role already satisfies the test.
 */
export async function resolveUserByCapability<
  TUser,
  TContext extends CapabilityContext,
>(params: {
  users: TUser[];
  capability: string;
  wantsCapability: boolean;
  fetchContext: (user: TUser) => Promise<TContext>;
}) {
  if (params.users.length === 0) return null;

  type Result =
    | { user: TUser; ok: true; context: TContext }
    | { user: TUser; ok: false; error: unknown };
  const results: Array<Result | undefined> = [];
  let nextIndex = 0;
  let firstError: unknown;

  return new Promise<{ user: TUser; context: TContext } | null>(
    (resolve, reject) => {
      let settled = false;
      const inspect = () => {
        while (!settled && results[nextIndex]) {
          const result = results[nextIndex]!;
          nextIndex += 1;
          if (result.ok === false) {
            firstError ??= result.error;
            continue;
          }
          const capabilities = Array.isArray(result.context?.me?.capabilities)
            ? result.context.me.capabilities
            : [];
          const capabilityAllowed = hasCapability(
            resolveCapabilitySet(capabilities),
            params.capability,
          );
          if (capabilityAllowed === params.wantsCapability) {
            settled = true;
            resolve({ user: result.user, context: result.context });
            return;
          }
        }
        if (nextIndex !== params.users.length) return;
        settled = true;
        if (firstError !== undefined) {
          reject(firstError);
          return;
        }
        resolve(null);
      };

      params.users.forEach((user, index) => {
        Promise.resolve()
          .then(() => params.fetchContext(user))
          .then(
            (context) => {
              results[index] = { user, ok: true, context };
              inspect();
            },
            (error: unknown) => {
              results[index] = { user, ok: false, error };
              inspect();
            },
          );
      });
    },
  );
}
