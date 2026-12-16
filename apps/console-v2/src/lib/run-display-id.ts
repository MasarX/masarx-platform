// Operator-facing route run code (`RUN-…`), shared by the demo projection of
// `v_route_run_directory`, the MSW handlers and the Dispatch fallback when a
// directory row has no `run_display_id`.
//
// - UUID ids mirror the server view
//   (`'RUN-' || upper(substr(replace(id::text, '-', ''), 1, 6))`), so demo and
//   live rows show the same code.
// - Any other id keeps its whole distinguishing code: a leading `run` prefix is
//   dropped (so `run_2841` reads `RUN-2841`, never `RUN-RUN284`) and separators
//   collapse to single hyphens. Nothing is truncated, so distinct seed ids stay
//   distinct.

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RUN_PREFIX_RE = /^run(?![a-z])/i;

export function formatRunDisplayId(id: unknown): string {
  const raw = String(id ?? '').trim();
  if (!raw) return '';
  if (UUID_RE.test(raw)) {
    return `RUN-${raw.replace(/-/g, '').slice(0, 6).toUpperCase()}`;
  }
  const code = raw
    .replace(RUN_PREFIX_RE, '')
    .replace(/[^a-z0-9]+/gi, '-')
    .replace(/^-+|-+$/g, '')
    .toUpperCase();
  return code ? `RUN-${code}` : raw.toUpperCase();
}
