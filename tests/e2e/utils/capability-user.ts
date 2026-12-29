import { hasCapability, resolveCapabilitySet } from "./capabilities";

type CapabilityContext = {
  me?: {
    capabilities?: unknown;
  } | null;
} | null;

/** Resolves the first user with the requested capability without serially probing every fixture. */
export async function resolveUserByCapability<
  TUser,
  TContext extends CapabilityContext,
>(params: {
  users: TUser[];
  capability: string;
  wantsCapability: boolean;
  fetchContext: (user: TUser) => Promise<TContext>;
}) {
  const candidates = await Promise.all(
    params.users.map(async (user) => ({
      user,
      context: await params.fetchContext(user),
    })),
  );

  return (
    candidates.find(({ context }) => {
      const capabilities = Array.isArray(context?.me?.capabilities)
        ? context.me.capabilities
        : [];
      const capabilityAllowed = hasCapability(
        resolveCapabilitySet(capabilities),
        params.capability,
      );
      return capabilityAllowed === params.wantsCapability;
    }) ?? null
  );
}
