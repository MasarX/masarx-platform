export type ExternalIntakeTokenTarget = 'api-gateway' | 'webhook-tester';

export interface ExternalIntakeTokenOwner {
  user_id: string;
  organization_id: string;
}

export interface ExternalIntakeTokenHandoff extends ExternalIntakeTokenOwner {
  token: string;
  source_id?: string | null;
  source_name?: string | null;
  created_at: number;
}

const STORAGE_PREFIX = 'masarx.external-intake.source-token-handoff.v1';
const TOKEN_HANDOFF_TTL_MS = 10 * 60 * 1000;

function storageKey(target: ExternalIntakeTokenTarget): string {
  return `${STORAGE_PREFIX}.${target}`;
}

function browserSessionStorage(): Storage | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.sessionStorage ?? null;
  } catch {
    return null;
  }
}

function normalizeOwner(owner: Partial<ExternalIntakeTokenOwner> | null | undefined): ExternalIntakeTokenOwner | null {
  const userId = typeof owner?.user_id === 'string' ? owner.user_id.trim() : '';
  const organizationId = typeof owner?.organization_id === 'string' ? owner.organization_id.trim() : '';
  if (!userId || !organizationId) return null;
  return { user_id: userId, organization_id: organizationId };
}

function parseExternalIntakeSourceTokenHandoff(
  raw: string,
  now: number,
): ExternalIntakeTokenHandoff | null {
  try {
    const parsed = JSON.parse(raw) as Partial<ExternalIntakeTokenHandoff>;
    const token = typeof parsed.token === 'string' ? parsed.token.trim() : '';
    const createdAt = typeof parsed.created_at === 'number' ? parsed.created_at : 0;
    const owner = normalizeOwner(parsed);
    if (!token || !owner || !createdAt || now - createdAt > TOKEN_HANDOFF_TTL_MS) return null;
    return {
      token,
      source_id: typeof parsed.source_id === 'string' && parsed.source_id.trim() ? parsed.source_id.trim() : null,
      source_name: typeof parsed.source_name === 'string' && parsed.source_name.trim() ? parsed.source_name.trim() : null,
      user_id: owner.user_id,
      organization_id: owner.organization_id,
      created_at: createdAt,
    };
  } catch {
    return null;
  }
}

function matchesOwner(
  handoff: ExternalIntakeTokenHandoff | null,
  owner: Partial<ExternalIntakeTokenOwner> | null | undefined,
): handoff is ExternalIntakeTokenHandoff {
  if (!handoff) return false;
  const expected = normalizeOwner(owner);
  if (!expected) return false;
  return (
    handoff.user_id === expected.user_id &&
    handoff.organization_id === expected.organization_id
  );
}

export function stashExternalIntakeSourceToken(
  target: ExternalIntakeTokenTarget,
  handoff: Omit<ExternalIntakeTokenHandoff, 'created_at'>,
): boolean {
  const storage = browserSessionStorage();
  if (!storage) return false;
  const key = storageKey(target);
  const token = handoff.token.trim();
  const owner = normalizeOwner(handoff);
  if (!token || !owner) {
    try {
      storage.removeItem(key);
    } catch {
      return false;
    }
    return false;
  }
  const payload: ExternalIntakeTokenHandoff = {
    token,
    source_id: handoff.source_id ?? null,
    source_name: handoff.source_name ?? null,
    user_id: owner.user_id,
    organization_id: owner.organization_id,
    created_at: Date.now(),
  };
  try {
    storage.setItem(key, JSON.stringify(payload));
    return true;
  } catch {
    return false;
  }
}

export function consumeExternalIntakeSourceToken(
  target: ExternalIntakeTokenTarget,
  owner: ExternalIntakeTokenOwner,
  now = Date.now(),
): ExternalIntakeTokenHandoff | null {
  const storage = browserSessionStorage();
  if (!storage) return null;
  const key = storageKey(target);
  const raw = storage.getItem(key);
  if (!raw) return null;
  storage.removeItem(key);
  const handoff = parseExternalIntakeSourceTokenHandoff(raw, now);
  return matchesOwner(handoff, owner) ? handoff : null;
}

export function peekExternalIntakeSourceToken(
  target: ExternalIntakeTokenTarget,
  owner: ExternalIntakeTokenOwner,
  now = Date.now(),
): ExternalIntakeTokenHandoff | null {
  const storage = browserSessionStorage();
  if (!storage) return null;
  const key = storageKey(target);
  const raw = storage.getItem(key);
  if (!raw) return null;
  const handoff = parseExternalIntakeSourceTokenHandoff(raw, now);
  if (!matchesOwner(handoff, owner)) {
    storage.removeItem(key);
    return null;
  }
  return handoff;
}

export function clearExternalIntakeSourceToken(target: ExternalIntakeTokenTarget): void {
  const storage = browserSessionStorage();
  if (!storage) return;
  storage.removeItem(storageKey(target));
}

export function clearAllExternalIntakeSourceTokens(): void {
  const storage = browserSessionStorage();
  if (!storage) return;
  try {
    for (let index = storage.length - 1; index >= 0; index -= 1) {
      const key = storage.key(index);
      if (key?.startsWith(`${STORAGE_PREFIX}.`)) {
        storage.removeItem(key);
      }
    }
  } catch {
    // Sign-out and tenant switching must still complete if storage access throws.
  }
}

export function pruneExternalIntakeSourceTokensForOwner(
  owner: ExternalIntakeTokenOwner,
  now = Date.now(),
): void {
  const storage = browserSessionStorage();
  if (!storage) return;
  const expected = normalizeOwner(owner);
  if (!expected) {
    clearAllExternalIntakeSourceTokens();
    return;
  }
  try {
    for (let index = storage.length - 1; index >= 0; index -= 1) {
      const key = storage.key(index);
      if (!key?.startsWith(`${STORAGE_PREFIX}.`)) continue;
      const raw = storage.getItem(key);
      const handoff = raw ? parseExternalIntakeSourceTokenHandoff(raw, now) : null;
      if (!matchesOwner(handoff, expected)) {
        storage.removeItem(key);
      }
    }
  } catch {
    // Hydration must still complete if storage access throws.
  }
}
