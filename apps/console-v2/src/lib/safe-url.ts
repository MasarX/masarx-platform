import { isLoopbackHostname } from '@masarx/ui/url-guard';

const ENCODED_BACKSLASH_RE = /%5c/i;
const FALLBACK_ORIGIN = 'https://console.invalid';

function hasControlChar(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/**
 * Validates that a signed download or media URL uses HTTPS (or loopback HTTP in local dev),
 * contains no embedded credentials, backslashes, or control characters.
 */
export function normalizeSafeExternalResourceUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.startsWith('//') || trimmed.includes('\\') || hasControlChar(trimmed)) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (
      parsed.protocol !== 'https:' &&
      !(parsed.protocol === 'http:' && isLoopbackHostname(parsed.hostname))
    ) {
      return null;
    }
    if (parsed.username || parsed.password) return null;
    return trimmed;
  } catch {
    return null;
  }
}

/**
 * Validates that a navigation fallback target stays on the current origin and rejects
 * dangerous schemes, protocol-relative URLs, backslashes, and control characters.
 */
export function normalizeSafeSameOriginHref(href: unknown): string | null {
  if (typeof href !== 'string') return null;
  const trimmed = href.trim();
  if (
    !trimmed ||
    !trimmed.startsWith('/') ||
    trimmed.startsWith('//') ||
    trimmed.includes('\\') ||
    ENCODED_BACKSLASH_RE.test(trimmed) ||
    hasControlChar(trimmed)
  ) {
    return null;
  }
  const baseOrigin =
    typeof window !== 'undefined' && /^https?:\/\//i.test(window.location?.origin ?? '')
      ? window.location.origin
      : FALLBACK_ORIGIN;
  try {
    const parsed = new URL(trimmed, baseOrigin);
    if (parsed.origin !== baseOrigin || parsed.username || parsed.password) return null;
    if (!parsed.pathname.startsWith('/') || parsed.pathname.startsWith('//')) return null;
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return null;
  }
}
