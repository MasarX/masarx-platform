const UUID_SEGMENT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OPAQUE_SEGMENT = /^[A-Za-z0-9_-]{20,}$/;
const PHONE_SEGMENT = /^\+?[0-9\u0660-\u0669\u06f0-\u06f9 ()-]{8,}$/;

/** Keep route dimensions useful for performance analysis without persisting IDs. */
export function sanitizeRumRoute(pathname: string): string {
  const path = String(pathname || '/').split(/[?#]/, 1)[0] || '/';
  return `/${path
    .split('/')
    .filter(Boolean)
    .map((segment) => (/^\d+$/.test(segment) || UUID_SEGMENT.test(segment) || OPAQUE_SEGMENT.test(segment) || PHONE_SEGMENT.test(segment) || segment.includes('@') || segment.length > 64 ? '[id]' : segment))
    .join('/')}`;
}

export function resolveRumRelease(value?: string | null): string {
  const release = String(value ?? '').trim();
  return release && release.length <= 128 && !/[\s]/.test(release) ? release : 'unknown';
}
