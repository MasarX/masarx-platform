// auth.ts - Console V2 Supabase auth/session seam.
//
// The frontend authenticates through Supabase Auth, then hydrates Console
// identity from the canonical api.ui_me_v1 RPC. The shell and guards consume
// only the normalized User/Scope/Capability shape from this file.
import type { Session } from '@supabase/supabase-js';
import { isUnknownAccountError } from '@masarx/ui/auth-errors';
import { readConsoleLocale, translateAdapterMessage, type Locale } from './i18n-catalog';
import { clearAllExternalIntakeSourceTokens } from './external-intake-token-handoff';
import { getSupabaseClient, rpc } from './supabase';
import {
  assertValidUserAccessScope,
  type AccessScopeType,
  type Capability,
  type Scope,
  type User,
} from '../types/domain';

export const CONSOLE_LOGIN_PATH = '/login';
export const CONSOLE_AUTH_CALLBACK_PATH = '/auth/callback';
export const CONSOLE_AUTH_REDIRECT_STORAGE_KEY = 'console-v2.auth.redirect-to';

export type ConsoleAuthStatus =
  | 'loading'
  | 'authenticated'
  | 'mfa_required'
  | 'unauthenticated'
  | 'error';

/** A staff member's time-limited visit to one organization. */
export interface IdentitySupportSession {
  id: string;
  organization_id: string;
  organization_name: string;
  expires_at: string;
  allow_changes: boolean;
}

export interface ConsoleIdentitySnapshot {
  user: User;
  scope: Scope;
  capabilities: Capability[];
  supportSession: IdentitySupportSession | null;
}

export interface UiMePayload {
  user?: Record<string, unknown> | null;
  org?: Record<string, unknown> | null;
  access_scope?: Record<string, unknown> | null;
  capabilities?: unknown;
  roles?: unknown;
  role_keys?: unknown;
  support_session?: Record<string, unknown> | null;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function nullableString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function readStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string' && item.length > 0)
    : [];
}

function normalizeAccessScopeType(value: unknown): AccessScopeType {
  if (
    value === 'platform' ||
    value === 'tenant' ||
    value === 'client' ||
    value === 'sender'
  ) {
    return value;
  }
  throw new Error(`Unsupported Console access scope: ${String(value ?? '')}`);
}

function normalizeCapabilities(value: unknown): Capability[] {
  return readStringArray(value) as Capability[];
}

function buildScope(args: {
  accessScopeType: AccessScopeType;
  accessScopeId: string | null;
  accessScopeLabel?: string;
  orgId: string;
  orgName?: string;
  locale: Locale;
}): Scope {
  const scope: Scope = {};
  if (args.accessScopeType === 'platform') {
    scope.global = {
      id: 'platform',
      label: translateAdapterMessage('consoleFinal.auth.platformScope', args.locale),
      rank: 1,
    };
  }
  if (args.orgId) {
    scope.tenant = {
      id: args.orgId,
      label: args.orgName,
      rank: 2,
      scopeKey: `organization:${args.orgId}`,
    };
  }
  if (args.accessScopeType === 'client' && args.accessScopeId) {
    scope.client = {
      id: args.accessScopeId,
      label: args.accessScopeLabel,
      rank: 3,
    };
  }
  if (args.accessScopeType === 'sender' && args.accessScopeId) {
    scope.sender = {
      id: args.accessScopeId,
      label: args.accessScopeLabel,
      rank: 4,
    };
  }
  return scope;
}

function readSupportSession(value: unknown): IdentitySupportSession | null {
  const row = asRecord(value);
  const id = nullableString(row.id);
  const expiresAt = nullableString(row.expires_at);
  if (!id || !expiresAt) return null;
  return {
    id,
    organization_id: asString(row.organization_id),
    organization_name: asString(row.organization_name),
    expires_at: expiresAt,
    allow_changes: row.allow_changes === true,
  };
}

export function normalizeUiMePayload(
  payload: UiMePayload,
  locale: Locale = readConsoleLocale(),
): ConsoleIdentitySnapshot {
  const userPayload = asRecord(payload.user);
  const orgPayload = asRecord(payload.org);
  const accessScopePayload = asRecord(payload.access_scope);

  const accessScopeType = normalizeAccessScopeType(
    accessScopePayload.scope_type ?? userPayload.access_scope_type,
  );
  const accessScopeId = nullableString(
    accessScopePayload.scope_id ?? userPayload.access_scope_id,
  );
  assertValidUserAccessScope(accessScopeType, accessScopeId);

  const orgId = asString(orgPayload.id ?? userPayload.organization_id);
  const orgName = asString(orgPayload.name);
  const capabilities = normalizeCapabilities(payload.capabilities);
  const roleKeys = readStringArray(payload.role_keys ?? payload.roles);
  const userType = asString(userPayload.user_type);
  const role = roleKeys[0] ?? userType;
  const name =
    asString(userPayload.name) ||
    asString(userPayload.full_name) ||
    asString(userPayload.email, translateAdapterMessage('consoleFinal.auth.consoleUser', locale));

  const user: User = {
    id: asString(userPayload.id),
    name,
    email: asString(userPayload.email) || undefined,
    role,
    capabilities,
    access_scope_type: accessScopeType,
    access_scope_id: accessScopeId,
    organization_id: orgId,
    status: asString(userPayload.status) || undefined,
  };

  if (!user.id) throw new Error('Console identity is missing user.id');
  if (!user.organization_id) {
    throw new Error('Console identity is missing organization_id');
  }

  return {
    user,
    capabilities,
    supportSession: readSupportSession(payload.support_session),
    scope: buildScope({
      accessScopeType,
      accessScopeId,
      accessScopeLabel: asString(accessScopePayload.scope_label),
      orgId,
      orgName,
      locale,
    }),
  };
}

export function getConsoleAuthClient() {
  return getSupabaseClient();
}

const FALLBACK_CONSOLE_ORIGIN = 'https://example.invalid';
const HTTP_ORIGIN_RE = /^https?:\/\//i;
const ENCODED_BACKSLASH_RE = /%5c/i;

function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function hasUnsafeRedirectCharacters(value: string): boolean {
  return value.includes('\\') || ENCODED_BACKSLASH_RE.test(value) || hasControlCharacter(value);
}

function resolveConsoleOrigin(): string {
  if (typeof window !== 'undefined') {
    const origin = window.location?.origin;
    if (typeof origin === 'string' && HTTP_ORIGIN_RE.test(origin)) {
      return origin;
    }
  }
  return FALLBACK_CONSOLE_ORIGIN;
}

export function isConsoleAuthRoute(pathname: string): boolean {
  return (
    pathname === CONSOLE_LOGIN_PATH ||
    pathname.startsWith(`${CONSOLE_LOGIN_PATH}/`) ||
    pathname === '/auth' ||
    pathname.startsWith('/auth/')
  );
}

export function normalizeConsoleAuthRedirect(path: unknown): string {
  if (typeof path !== 'string' || path.length === 0) return '/';
  if (hasUnsafeRedirectCharacters(path)) return '/';
  if (!path.startsWith('/') || path.startsWith('//')) return '/';

  const baseOrigin = resolveConsoleOrigin();
  try {
    const parsed = new URL(path, baseOrigin);
    if (parsed.origin !== baseOrigin) return '/';
    if (parsed.username || parsed.password) return '/';
    if (!parsed.pathname.startsWith('/') || parsed.pathname.startsWith('//')) return '/';
    if (isConsoleAuthRoute(parsed.pathname)) return '/';
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return '/';
  }
}

export function getCurrentConsolePath(): string {
  if (typeof window === 'undefined') return '/';
  const current = `${window.location.pathname}${window.location.search}${window.location.hash}`;
  return normalizeConsoleAuthRedirect(current);
}

export function rememberConsoleAuthRedirect(path = getCurrentConsolePath()): void {
  if (typeof window === 'undefined') return;
  const safePath = normalizeConsoleAuthRedirect(path);
  try {
    window.localStorage.setItem(CONSOLE_AUTH_REDIRECT_STORAGE_KEY, safePath);
  } catch {
    /* ignore storage failures */
  }
}

export function consumeConsoleAuthRedirect(): string {
  if (typeof window === 'undefined') return '/';
  try {
    const stored = window.localStorage.getItem(CONSOLE_AUTH_REDIRECT_STORAGE_KEY);
    window.localStorage.removeItem(CONSOLE_AUTH_REDIRECT_STORAGE_KEY);
    return normalizeConsoleAuthRedirect(stored);
  } catch {
    return '/';
  }
}

export function navigateToConsoleAuthTarget(
  target: unknown,
  mode: 'assign' | 'replace' = 'replace',
): void {
  if (typeof window === 'undefined') return;
  const normalizedPath = normalizeConsoleAuthRedirect(target);
  let safeHref = '/';

  if (typeof window.location?.origin === 'string' && HTTP_ORIGIN_RE.test(window.location.origin)) {
    try {
      const safeUrl = new URL(normalizedPath, window.location.origin);
      if (
        safeUrl.origin === window.location.origin &&
        !safeUrl.username &&
        !safeUrl.password &&
        safeUrl.pathname.startsWith('/') &&
        !safeUrl.pathname.startsWith('//') &&
        !isConsoleAuthRoute(safeUrl.pathname)
      ) {
        safeHref = `${window.location.origin}/${safeUrl.pathname.slice(1)}${safeUrl.search}${safeUrl.hash}`;
      }
    } catch {
      safeHref = '/';
    }
  }

  if (mode === 'replace') {
    window.location.replace(safeHref);
  } else {
    window.location.assign(safeHref);
  }
}

export function clearConsoleAuthRedirect(): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.removeItem(CONSOLE_AUTH_REDIRECT_STORAGE_KEY);
  } catch {
    /* ignore storage failures */
  }
}

export function getConsoleAuthRedirectUrl(): string {
  const configured = import.meta.env.VITE_AUTH_REDIRECT_URL as string | undefined;
  if (configured) return configured;
  if (typeof window === 'undefined') return CONSOLE_AUTH_CALLBACK_PATH;
  return `${window.location.origin}${CONSOLE_AUTH_CALLBACK_PATH}`;
}

function authCallbackParams(url: URL): URLSearchParams[] {
  const hash = url.hash.startsWith('#') ? url.hash.slice(1) : url.hash;
  return [
    url.searchParams,
    hash ? new URLSearchParams(hash) : new URLSearchParams(),
  ];
}

function authCallbackError(paramsList: URLSearchParams[]): string | null {
  for (const params of paramsList) {
    const error = params.get('error_description') ?? params.get('error');
    if (error) return error;
  }
  return null;
}

type ConsoleAuthClient = NonNullable<ReturnType<typeof getConsoleAuthClient>>;

/** Tokens from an emailed link, held until the person confirms the account they belong to. */
export interface ConsoleAuthLink {
  email: string;
  userId: string;
  accessToken: string;
  refreshToken: string;
}

async function assertNoOtherConsoleUser(client: ConsoleAuthClient, userId: string): Promise<void> {
  const { data, error } = await client.auth.getSession();
  if (error) throw error;
  if (data.session && data.session.user?.id !== userId) {
    throw new Error(translateAdapterMessage('consoleFinal.auth.linkForAnotherAccount', readConsoleLocale()));
  }
}

/**
 * Reads session tokens from the callback hash without starting a session. Anyone can put their own tokens in a
 * link and send it, so the caller must show `email` and wait for the person to accept before passing the link to
 * `completeConsoleAuthCallback`. The email comes from Auth, not from the token's own unverified claims. Tokens in
 * the query string are ignored: Auth never sends them there.
 */
export async function readConsoleAuthLink(): Promise<ConsoleAuthLink | null> {
  const client = getConsoleAuthClient();
  if (!client || typeof window === 'undefined') return null;
  const params = authCallbackParams(new URL(window.location.href));
  const accessToken = params[1].get('access_token')?.trim();
  const refreshToken = params[1].get('refresh_token')?.trim();
  if (!accessToken || !refreshToken || authCallbackError(params)) return null;
  const { data, error } = await client.auth.getUser(accessToken);
  if (error) throw error;
  if (!data.user?.email) {
    throw new Error(translateAdapterMessage('consoleFinal.auth.callbackNoSession', readConsoleLocale()));
  }
  await assertNoOtherConsoleUser(client, data.user.id);
  return { email: data.user.email, userId: data.user.id, accessToken, refreshToken };
}

export async function signInConsoleWithPassword(args: {
  email: string;
  password: string;
}): Promise<Session | null> {
  const client = getConsoleAuthClient();
  if (!client) throw new Error('Supabase auth is not configured for Console V2');
  const { data, error } = await client.auth.signInWithPassword({
    email: args.email.trim(),
    password: args.password,
  });
  if (error) throw error;
  return data.session ?? null;
}

export async function sendConsoleMagicLink(email: string): Promise<void> {
  const client = getConsoleAuthClient();
  if (!client) throw new Error('Supabase auth is not configured for Console V2');
  const { error } = await client.auth.signInWithOtp({
    email: email.trim(),
    options: { shouldCreateUser: false, emailRedirectTo: getConsoleAuthRedirectUrl() },
  });
  if (error && !isUnknownAccountError(error)) throw error;
}

async function finishConsoleAuthCallback(
  session: Session | null,
  locale: Locale = readConsoleLocale(),
): Promise<Session> {
  if (!session) {
    throw new Error(translateAdapterMessage('consoleFinal.auth.callbackNoSession', locale));
  }
  if (session.user?.invited_at) {
    const result = await rpc<{ status?: string }>('tenant_user_invite_accept_v1', {
      p_user_id: session.user.id,
    }).catch((error: unknown) => {
      if (asRecord(error).code === 'PT410') return { status: 'expired' };
      throw error;
    });
    if (result?.status === 'expired') {
      throw new Error(translateAdapterMessage('consoleFinal.auth.inviteExpired', locale));
    }
    if (result?.status === 'suspended') {
      throw new Error(translateAdapterMessage('consoleFinal.auth.accountSuspended', locale));
    }
    if (result?.status !== 'active') {
      throw new Error(translateAdapterMessage('consoleFinal.auth.inviteAcceptFailed', locale));
    }
  }
  return session;
}

/** Finishes a callback. `confirmedLink` is a link the person accepted; without it no token from the URL is used. */
export async function completeConsoleAuthCallback(confirmedLink?: ConsoleAuthLink): Promise<Session | null> {
  const client = getConsoleAuthClient();
  if (!client) throw new Error('Supabase auth is not configured for Console V2');
  if (typeof window !== 'undefined') {
    const url = new URL(window.location.href);
    const paramsList = authCallbackParams(url);
    const callbackError = authCallbackError(paramsList);
    if (callbackError) throw new Error(callbackError);
    const code = url.searchParams.get('code');
    if (code) {
      const { data, error } = await client.auth.exchangeCodeForSession(code);
      if (error) throw error;
      return finishConsoleAuthCallback(data.session);
    }
    if (confirmedLink) {
      await assertNoOtherConsoleUser(client, confirmedLink.userId);
      const { data, error } = await client.auth.setSession({
        access_token: confirmedLink.accessToken,
        refresh_token: confirmedLink.refreshToken,
      });
      if (error) throw error;
      return finishConsoleAuthCallback(data.session);
    }
  }
  const { data, error } = await client.auth.getSession();
  if (error) throw error;
  return finishConsoleAuthCallback(data.session);
}

export async function hydrateConsoleIdentity(): Promise<ConsoleIdentitySnapshot> {
  const payload = await rpc<UiMePayload>('ui_me_v1');
  if (!payload) throw new Error('Console identity RPC returned no payload');
  return normalizeUiMePayload(payload);
}

export async function signOutConsole(): Promise<void> {
  const client = getConsoleAuthClient();
  if (!client) throw new Error('Supabase auth is not configured for Console V2');
  const { error } = await client.auth.signOut();
  if (error) throw error;
  clearConsoleAuthRedirect();
  clearAllExternalIntakeSourceTokens();
}
