/** Return a build-time route template, never any user-supplied path text. */
export function sanitizeRumRoute(pathname: string, routes: string): string {
  const [pathnameOnly = ''] = pathname.split(/[?#]/, 1);
  const parts = pathnameOnly.split('/').filter(Boolean);
  const templates = routes.split('\n');
  const path = '/' + parts.join('/');
  if (templates.includes(path)) return path;

  return templates.find((template) => {
    const segments = template.split('/').filter(Boolean);
    return template.includes('[id]') && segments.length === parts.length &&
      segments.every((segment, index) => segment === '[id]' || segment === parts[index]);
  }) ?? '/[unknown]';
}

export function resolveRumRelease(value?: string | null): string {
  const release = String(value ?? '').trim();
  // A full commit SHA looks like an opaque token to the telemetry redactor.
  if (/^[0-9a-f]{40}$/i.test(release)) return release.slice(0, 12);
  return /^[a-z0-9][a-z0-9.+_-]{0,127}$/i.test(release) ? release : 'unknown';
}
