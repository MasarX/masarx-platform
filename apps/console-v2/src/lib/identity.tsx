// identity.tsx - current user, scope, capabilities, and auth state.
//
// The 4-tier `access_scope_type` model and the helpers below mirror the backend
// SSOT in `supabase/migrations/202512291310_users_access_scope_model.sql`:
//
//   Backend SQL helper          | Frontend equivalent on `useIdentity()`
//   ----------------------------|---------------------------------------------
//   is_platform_user()          | isPlatformUser()
//   current_user_scope_type()   | currentScopeType()
//   current_user_scope_id()     | currentScopeId()
//   current_user_org_id()       | currentTenantId()  (active tenant lens)
import {
  createContext,
  Fragment,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { useQueryClient } from '@tanstack/react-query';
import * as ds from './data-source';
import {
  getConsoleAuthClient,
  hydrateConsoleIdentity,
  type ConsoleAuthStatus,
  type ConsoleIdentitySnapshot,
  type IdentitySupportSession,
} from './auth';
import { isMfaRequired } from '@masarx/ui/auth-assurance';
import { hasWildcardCapability } from './capabilities';
import {
  clearAllExternalIntakeSourceTokens,
  pruneExternalIntakeSourceTokensForOwner,
} from './external-intake-token-handoff';
import { removeUnownedSavedViews, savedViewKey } from './saved-view-key';
import {
  assertValidUserAccessScope,
  type AccessScopeType,
  type Capability,
  type CurrentUserContext,
  type Id,
  type Scope,
  type User,
} from '../types/domain';

interface IdentityCtx extends CurrentUserContext {
  authStatus: ConsoleAuthStatus;
  authError: string | null;
  /** Set while staff work inside one organization on a time-limited support visit. */
  supportSession: IdentitySupportSession | null;
  isAuthenticated: boolean;
  isAuthLoading: boolean;
  refreshSession: () => Promise<void>;
  hasCapability: (cap: Capability | null | undefined) => boolean;
  setRole: (roleId: string) => void;
  switchScope: (scope: Partial<Scope>) => void;
  isPlatformUser: () => boolean;
  isTenantUser: () => boolean;
  /** True when the user is client- or sender-scoped (Portal users). */
  isPortalUser: () => boolean;
  currentScopeType: () => AccessScopeType;
  currentScopeId: () => Id | null;
  /** The user's home org id (`users.organization_id`). */
  currentTenantId: () => Id;
  /** Deterministic cache owner for the active organization or hierarchy node. */
  currentScopeKey: () => string;
}

export type { AccessScopeType };

const Ctx = createContext<IdentityCtx | null>(null);

const ANONYMOUS_USER: User = {
  id: '',
  name: '',
  role: '',
  capabilities: [],
  access_scope_type: 'tenant',
  access_scope_id: null,
  organization_id: '',
};

const EMPTY_SCOPE: Scope = {};
const ACTIVE_TENANT_SCOPE_STORAGE_PREFIX = 'nzxmhryhtqlzoshjkyozkpup.example.invalidnsoleV2.activeTenantScope.';
const IDENTITY_REFRESH_TIMEOUT_MS = 15_000;

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = globalThis.setTimeout(() => reject(new Error(message)), timeoutMs);
    promise.then(
      (value) => {
        globalThis.clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        globalThis.clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function activeTenantScopeStorageKey(userId: Id): string {
  return `${ACTIVE_TENANT_SCOPE_STORAGE_PREFIX}${userId}`;
}

function storage(): Storage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

function readPersistedActiveTenantScope(user: User): Scope | null {
  if (user.access_scope_type !== 'platform' || !user.id) return null;
  const store = storage();
  if (!store) return null;

  try {
    const raw = store.getItem(activeTenantScopeStorageKey(user.id));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<Scope> | null;
    const tenant = parsed?.tenant;
    if (!tenant || typeof tenant.id !== 'string' || tenant.id.trim().length === 0) return null;
    return {
      tenant: {
        id: tenant.id,
        label:
          typeof tenant.label === 'string' && tenant.label.trim().length > 0
            ? tenant.label
            : tenant.id,
        rank: typeof tenant.rank === 'number' ? tenant.rank : 2,
        scopeKey:
          typeof tenant.scopeKey === 'string' && tenant.scopeKey.trim().length > 0
            ? tenant.scopeKey
            : `organization:${tenant.id}`,
      },
    };
  } catch {
    return null;
  }
}

function persistActiveTenantScope(user: User, scope: Scope): void {
  if (user.access_scope_type !== 'platform' || !user.id) return;
  const store = storage();
  if (!store) return;

  const key = activeTenantScopeStorageKey(user.id);
  const tenant = scope.tenant;
  if (!tenant?.id) {
    store.removeItem(key);
    return;
  }
  store.setItem(
    key,
    JSON.stringify({
      tenant: {
        id: tenant.id,
        label: tenant.label ?? tenant.id,
        rank: tenant.rank ?? 2,
        scopeKey: tenant.scopeKey ?? `organization:${tenant.id}`,
      },
    }),
  );
}

function resolveScopeKey(scope: Scope, organizationId?: Id | null): string {
  const key = scope.tenant?.scopeKey?.trim();
  if (key) return key;
  const tenantId = scope.tenant?.id ?? organizationId;
  return tenantId ? `organization:${tenantId}` : 'platform';
}

function clearPersistedActiveTenantScopes(): void {
  const store = storage();
  if (!store) return;

  const keys: string[] = [];
  for (let index = 0; index < store.length; index += 1) {
    const key = store.key(index);
    if (key?.startsWith(ACTIVE_TENANT_SCOPE_STORAGE_PREFIX)) keys.push(key);
  }
  keys.forEach((key) => store.removeItem(key));
}

interface LiveIdentityState {
  authStatus: ConsoleAuthStatus;
  authError: string | null;
  snapshot: ConsoleIdentitySnapshot | null;
}

function _resolveScopeFromUser(u: Partial<User> | undefined | null): {
  type: AccessScopeType;
  id: Id | null;
  organization_id: Id;
} {
  const type = (u?.access_scope_type ?? 'tenant') as AccessScopeType;
  const id = u?.access_scope_id ?? null;
  const organization_id = u?.organization_id ?? '';
  assertValidUserAccessScope(type, id);
  return { type, id, organization_id };
}

export interface IdentityProviderMockValue {
  user?: Partial<User>;
  scope?: Scope;
  capabilities?: Capability[];
  authStatus?: ConsoleAuthStatus;
  authError?: string | null;
  supportSession?: IdentitySupportSession | null;
  refreshSession?: () => Promise<void>;
}

export interface IdentityProviderProps {
  children: ReactNode;
  /**
   * Test/storybook override. Production leaves this undefined and uses either
   * Supabase live auth or the seed data-source fallback.
   */
  mockValue?: IdentityProviderMockValue;
}

export function IdentityProvider({ children, mockValue }: IdentityProviderProps) {
  const [tick, setTick] = useState(0);
  const bump = useCallback(() => setTick((t) => t + 1), []);
  const refreshSessionInFlight = useRef<Promise<void> | null>(null);
  const [liveIdentity, setLiveIdentity] = useState<LiveIdentityState>(() => ({
    authStatus: getConsoleAuthClient() ? 'loading' : 'authenticated',
    authError: null,
    snapshot: null,
  }));
  const [liveScopeOverride, setLiveScopeOverride] = useState<Scope | null>(null);
  const queryClient = useQueryClient();
  /** Whose rows the caches hold: user id and effective organization id. */
  const cacheOwner = useRef<string | null>(null);
  const [cacheEpoch, setCacheEpoch] = useState(0);
  const sessionUserId = useRef<string | null>(null);
  const authGeneration = useRef(0);
  const switchRequest = useRef(0);

  /**
   * Call before showing an identity. Another person, organization, support visit, or rights set
   * starts with empty caches and freshly mounted screens; an unchanged refresh keeps them.
   */
  const claimCaches = useCallback(
    (
      owner: {
        userId: Id;
        organizationId: Id;
        scopeKey?: string | null;
        supportSessionId?: string | null;
        accessScopeType?: AccessScopeType;
        accessScopeId?: Id | null;
        capabilities?: readonly Capability[];
      } | null,
      options?: { preserveStoredTokens?: boolean },
    ) => {
      if (owner) {
        pruneExternalIntakeSourceTokensForOwner({
          user_id: owner.userId,
          organization_id: owner.organizationId,
        });
      }
      const sortedCapabilities = owner?.capabilities ? [...new Set(owner.capabilities)].sort() : [];
      const next =
        owner &&
        JSON.stringify([
          owner.userId,
          owner.organizationId,
          owner.scopeKey ?? null,
          owner.supportSessionId ?? null,
          owner.accessScopeType ?? null,
          owner.accessScopeId ?? null,
          sortedCapabilities,
        ]);
      const previous = cacheOwner.current;
      if (previous === next) return;
      switchRequest.current += 1;
      cacheOwner.current = next;
      if (previous === null) return;
      void queryClient.cancelQueries();
      queryClient.clear();
      ds.resetConsoleLiveMetadata();
      if (!options?.preserveStoredTokens) {
        clearAllExternalIntakeSourceTokens();
      }
      setCacheEpoch((epoch) => epoch + 1);
    },
    [queryClient],
  );

  /** Drops the current identity and any refresh still running for it. */
  const dropIdentity = useCallback(
    (authStatus: 'unauthenticated' | 'loading') => {
      authGeneration.current += 1;
      refreshSessionInFlight.current = null;
      clearAllExternalIntakeSourceTokens();
      claimCaches(null);
      setLiveScopeOverride(null);
      setLiveIdentity({ authStatus, authError: null, snapshot: null });
    },
    [claimCaches],
  );

  const refreshSession = useCallback(async () => {
    if (refreshSessionInFlight.current) {
      return refreshSessionInFlight.current;
    }
    const client = getConsoleAuthClient();
    if (!client) {
      bump();
      return;
    }

    setLiveIdentity((prev) => {
      if (prev.authStatus === 'authenticated' && prev.snapshot) {
        return prev.authError === null ? prev : { ...prev, authError: null };
      }
      return {
        ...prev,
        authStatus: prev.authStatus === 'mfa_required' ? 'mfa_required' : 'loading',
        authError: null,
      };
    });

    const generation = authGeneration.current;
    const deadline = Date.now() + IDENTITY_REFRESH_TIMEOUT_MS;
    const remainingMs = () => Math.max(0, deadline - Date.now());
    const run = (async () => {
      try {
        const { data, error } = await withTimeout(
          client.auth.getSession(),
          remainingMs(),
          'Timed out reading Console session',
        );
        if (generation !== authGeneration.current) return;
        if (error) throw error;
        const nextSessionUserId = data.session?.user?.id ?? null;
        if (
          sessionUserId.current &&
          nextSessionUserId &&
          nextSessionUserId !== sessionUserId.current
        ) {
          sessionUserId.current = nextSessionUserId;
          clearAllExternalIntakeSourceTokens();
          claimCaches(null);
          setLiveScopeOverride(null);
          setLiveIdentity({ authStatus: 'loading', authError: null, snapshot: null });
        } else {
          // The first session can be read before the auth client reports it.
          sessionUserId.current ??= nextSessionUserId;
        }
        if (!data.session) {
          clearPersistedActiveTenantScopes();
          dropIdentity('unauthenticated');
          return;
        }
        const snapshot = await withTimeout(
          hydrateConsoleIdentity(),
          remainingMs(),
          'Timed out hydrating Console session',
        );
        if (generation !== authGeneration.current) return;
        const scopeOverride = snapshot.supportSession
          ? null
          : readPersistedActiveTenantScope(snapshot.user);
        const organizationId =
          snapshot.supportSession?.organization_id ||
          scopeOverride?.tenant?.id ||
          snapshot.user.organization_id;
        claimCaches({
          userId: snapshot.user.id,
          organizationId,
          scopeKey: resolveScopeKey(scopeOverride ?? snapshot.scope, organizationId),
          supportSessionId: snapshot.supportSession?.id ?? null,
          accessScopeType: snapshot.user.access_scope_type,
          accessScopeId: snapshot.user.access_scope_id,
          capabilities: snapshot.capabilities,
        });
        setLiveScopeOverride(scopeOverride);
        setLiveIdentity({
          authStatus: 'authenticated',
          authError: null,
          snapshot,
        });
      } catch (error) {
        if (generation !== authGeneration.current) return;
        const needsMfa = isMfaRequired(error);
        claimCaches(null, { preserveStoredTokens: true });
        setLiveScopeOverride(null);
        setLiveIdentity({
          authStatus: needsMfa ? 'mfa_required' : 'error',
          authError: needsMfa ? null : (error as Error).message || 'Unable to hydrate Console session',
          snapshot: null,
        });
      }
    })();
    refreshSessionInFlight.current = run;
    try {
      await run;
    } finally {
      if (refreshSessionInFlight.current === run) {
        refreshSessionInFlight.current = null;
      }
    }
  }, [bump, claimCaches, dropIdentity]);

  const value = useMemo<IdentityCtx>(() => {
    if (mockValue) {
      const caps = mockValue.capabilities ?? [];
      const capSet = new Set(caps);
      const liveUser = ds.getCurrentUser() as unknown as User;
      const overrideUser = mockValue.user ?? {};
      const scopeFields = _resolveScopeFromUser({
        access_scope_type: overrideUser.access_scope_type ?? liveUser?.access_scope_type,
        access_scope_id: overrideUser.access_scope_id ?? liveUser?.access_scope_id,
        organization_id: overrideUser.organization_id ?? liveUser?.organization_id,
      });
      const baseUser: User = {
        id: liveUser?.id ?? 'usr_test',
        name: liveUser?.name ?? 'Test User',
        role: liveUser?.role ?? '',
        capabilities: caps,
        access_scope_type: scopeFields.type,
        access_scope_id: scopeFields.id,
        organization_id: scopeFields.organization_id,
        ...(liveUser?.initials !== undefined ? { initials: liveUser.initials } : {}),
        ...(liveUser?.email !== undefined ? { email: liveUser.email } : {}),
      };
      const user: User = {
        ...baseUser,
        ...overrideUser,
        access_scope_type: scopeFields.type,
        access_scope_id: scopeFields.id,
        organization_id: scopeFields.organization_id,
        capabilities: caps,
      };
      const scope: Scope = mockValue.scope ?? (ds.getCurrentScope() as unknown as Scope) ?? {};
      const authStatus = mockValue.authStatus ?? 'authenticated';
      return {
        user,
        scope,
        capabilities: caps,
        authStatus,
        authError: mockValue.authError ?? null,
        supportSession: mockValue.supportSession ?? null,
        isAuthenticated: authStatus === 'authenticated',
        isAuthLoading: authStatus === 'loading',
        refreshSession: mockValue.refreshSession ?? (async () => {}),
        hasCapability: (cap) => {
          if (!cap) return true;
          if (authStatus !== 'authenticated') return false;
          if (hasWildcardCapability(capSet)) return true;
          return capSet.has(cap);
        },
        setRole: () => bump(),
        switchScope: () => bump(),
        isPlatformUser: () => user.access_scope_type === 'platform',
        isTenantUser: () => user.access_scope_type === 'tenant',
        isPortalUser: () =>
          user.access_scope_type === 'client' || user.access_scope_type === 'sender',
        currentScopeType: () => user.access_scope_type,
        currentScopeId: () => user.access_scope_id,
        currentTenantId: () => scope.tenant?.id ?? user.organization_id,
        currentScopeKey: () => resolveScopeKey(scope, user.organization_id),
      };
    }

    const authClient = getConsoleAuthClient();
    if (authClient) {
      const snapshot = liveIdentity.snapshot;
      const user = snapshot?.user ?? ANONYMOUS_USER;
      const baseScope = snapshot?.scope ?? EMPTY_SCOPE;
      const scope = liveScopeOverride ? { ...baseScope, ...liveScopeOverride } : baseScope;
      const capabilities = snapshot?.capabilities ?? [];
      const capSet = new Set(capabilities);
      return {
        user,
        scope,
        capabilities,
        authStatus: liveIdentity.authStatus,
        authError: liveIdentity.authError,
        supportSession: snapshot?.supportSession ?? null,
        isAuthenticated: liveIdentity.authStatus === 'authenticated',
        isAuthLoading: liveIdentity.authStatus === 'loading',
        refreshSession,
        hasCapability: (cap) => {
          if (!cap) return true;
          if (liveIdentity.authStatus !== 'authenticated') return false;
          if (hasWildcardCapability(capSet)) return true;
          return capSet.has(cap);
        },
        setRole: () => {},
        switchScope: (next) => {
          const merged = { ...(liveScopeOverride ?? baseScope), ...next };
          const requestedOrganizationId = merged.tenant?.id ?? user.organization_id;
          const requestedScopeKey = resolveScopeKey(merged, requestedOrganizationId);
          // Scope changes cross a server authorization boundary. The picker is only a request;
          // persist and replace the cache owner after the membership/platform RPC accepts it.
          const request = ++switchRequest.current;
          void (async () => {
            const { data, error } = await authClient.rpc('organization_switch_v1', {
              p_organization_id: requestedOrganizationId,
            });
            if (request !== switchRequest.current || error || data?.organization_id !== requestedOrganizationId) return;
            persistActiveTenantScope(user, merged);
            claimCaches({
              userId: user.id,
              organizationId: requestedOrganizationId,
              scopeKey: requestedScopeKey,
              supportSessionId: snapshot?.supportSession?.id ?? null,
              accessScopeType: user.access_scope_type,
              accessScopeId: user.access_scope_id,
              capabilities,
            });
            setLiveScopeOverride(merged);
          })();
        },
        isPlatformUser: () => user.access_scope_type === 'platform',
        isTenantUser: () => user.access_scope_type === 'tenant',
        isPortalUser: () =>
          user.access_scope_type === 'client' || user.access_scope_type === 'sender',
        currentScopeType: () => user.access_scope_type,
        currentScopeId: () => user.access_scope_id,
        currentTenantId: () => scope.tenant?.id ?? user.organization_id,
        currentScopeKey: () => resolveScopeKey(scope, user.organization_id),
      };
    }

    const user = ds.getCurrentUser() as unknown as User;
    const scope = ds.getCurrentScope() as unknown as Scope;
    const capabilities = ds.getCapabilities() as Capability[];
    return {
      user,
      scope,
      capabilities,
      authStatus: 'authenticated',
      authError: null,
      supportSession: null,
      isAuthenticated: true,
      isAuthLoading: false,
      refreshSession: async () => {
        bump();
      },
      hasCapability: (cap) => ds.hasCapability(cap),
      setRole: (roleId) => {
        ds.setRole(roleId);
        bump();
      },
      switchScope: (next) => {
        Object.assign(ds.getCurrentScope(), next);
        bump();
      },
      isPlatformUser: () => user.access_scope_type === 'platform',
      isTenantUser: () => user.access_scope_type === 'tenant',
      isPortalUser: () =>
        user.access_scope_type === 'client' || user.access_scope_type === 'sender',
      currentScopeType: () => user.access_scope_type ?? 'tenant',
      currentScopeId: () => user.access_scope_id ?? null,
      currentTenantId: () => scope.tenant?.id ?? user.organization_id ?? '',
      currentScopeKey: () => resolveScopeKey(scope, user.organization_id),
    };
  }, [tick, bump, mockValue, liveIdentity, liveScopeOverride, refreshSession, claimCaches]);

  useEffect(() => {
    if (mockValue) return undefined;
    const client = getConsoleAuthClient();
    if (!client) return undefined;

    void refreshSession();
    const { data } = client.auth.onAuthStateChange((_event, session) => {
      if (_event === 'SIGNED_OUT' || !session) {
        clearPersistedActiveTenantScopes();
        sessionUserId.current = null;
        dropIdentity('unauthenticated');
        return;
      }
      const nextUserId = session.user?.id ?? null;
      const previousUserId = sessionUserId.current;
      sessionUserId.current = nextUserId;
      // Another tab signed someone else in: requests already carry the new token.
      if (previousUserId && nextUserId !== previousUserId) dropIdentity('loading');
      void refreshSession();
    });

    return () => {
      switchRequest.current += 1;
      data.subscription.unsubscribe();
    };
  }, [mockValue, refreshSession, dropIdentity]);

  // Views saved before keys named their owner could belong to anyone, so they are deleted, not moved.
  useEffect(removeUnownedSavedViews, []);

  return (
    <Ctx.Provider value={value}>
      <Fragment key={cacheEpoch}>{children}</Fragment>
    </Ctx.Provider>
  );
}

export function useIdentity() {
  const ctx = useContext(Ctx);
  if (!ctx) throw new Error('useIdentity outside IdentityProvider');
  return ctx;
}

/** Browser storage key for this person's saved view of a list in the organization now open. */
export function useSavedViewKey(viewId: string | undefined): string | null {
  const { user, currentTenantId } = useIdentity();
  return savedViewKey(user.id, currentTenantId(), viewId);
}

export function useCapability(cap: Capability | null | undefined) {
  return useIdentity().hasCapability(cap);
}
