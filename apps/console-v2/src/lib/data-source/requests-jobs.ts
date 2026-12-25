// requests-jobs.ts: request history, template step fingerprints and background work reads.
// All reads go through `ui_list_resource_v1`; none of these resources has a write contract.
import { liveRpc, normalizeLiveListResult, ui_list_resource_v1, type ListResult } from '../data-source';

export type RequestStatus = 'pending' | 'processing' | 'completed' | 'failed' | 'skipped';

/** Matches the `event_type` filter of the `requests` resource, which the server compares with ILIKE. */
export const REQUEST_KINDS = {
  asked: ['%request%'],
  settings: ['settings_change%'],
  access: ['capability_grant%', 'user_role%', 'role.%', 'session.%', 'users.%'],
  shipments: ['shipment%', 'address%', 'label%'],
  support: ['support_case%'],
  fleet: ['fleet.%', 'compliance.%', 'route%'],
  partners: ['participant_request%', 'marketplace%'],
} as const;

export type RequestKind = keyof typeof REQUEST_KINDS | 'all';

export const REQUEST_PAGE_SIZE = 100;

export interface RequestRow extends Record<string, unknown> {
  id: string;
  event_type?: string | null;
  resource_type?: string | null;
  resource_id?: string | null;
  workflow_run_id?: string | null;
  correlation_id?: string | null;
  status?: string | null;
  created_at: string;
  processed_at?: string | null;
  error_reason?: string | null;
  payload?: Record<string, unknown> | null;
}

export interface RequestListArgs {
  status?: RequestStatus;
  kind: RequestKind;
  page: number;
}

function matchesPattern(value: string, pattern: string): boolean {
  const text = value.toLowerCase();
  const needle = pattern.replaceAll('%', '');
  return pattern.startsWith('%') ? text.includes(needle) : text.startsWith(needle);
}

export async function listRequests({ status, kind, page }: RequestListArgs): Promise<ListResult<RequestRow>> {
  const patterns: readonly string[] | null = kind === 'all' ? null : REQUEST_KINDS[kind];
  const live = await liveRpc('ui_list_resource_v1', {
    p_resource: 'requests',
    p_filters: {
      ...(status ? { status } : {}),
      ...(patterns ? { event_type: patterns } : {}),
    },
    p_limit: REQUEST_PAGE_SIZE,
    p_offset: page * REQUEST_PAGE_SIZE,
    p_sort: { key: 'created_at', direction: 'desc' },
  });
  if (live) return normalizeLiveListResult<RequestRow>(live.data, page, REQUEST_PAGE_SIZE);

  const all = await ui_list_resource_v1<RequestRow>('requests', {
    filter: status ? { status } : {},
    sort: { key: 'created_at', dir: 'desc' },
    page_size: 1000,
  });
  const rows = patterns
    ? all.rows.filter((row) =>
        patterns.some((pattern) => matchesPattern(String(row.event_type ?? ''), pattern)),
      )
    : all.rows;
  return { rows: rows.slice(page * REQUEST_PAGE_SIZE, (page + 1) * REQUEST_PAGE_SIZE), total: rows.length };
}

export interface TemplateFingerprint extends Record<string, unknown> {
  id: string;
  name?: string | null;
  status?: string | null;
  version?: string | number | null;
  scope_type?: string | null;
  scope_id?: string | null;
  created_at?: string | null;
  updated_at?: string | null;
  steps_checksum?: string | null;
}

const TEMPLATE_PAGE_SIZE = 200;

/** Steps without ids or display text, so a copied template compares equal to its source. */
function seedChecksum(steps: unknown): string | null {
  if (!Array.isArray(steps) || !steps.length) return null;
  return JSON.stringify(
    steps.map((step: Record<string, unknown>) => [
      step.kind,
      step.op,
      step.sub,
      step.branch,
      step.error_path ?? null,
    ]),
  );
}

/**
 * Every template the caller can see, with the checksum the server keeps for its steps.
 * Reads the base `workflow_templates` resource: the studio projection has no checksum.
 */
export async function listTemplateFingerprints(): Promise<TemplateFingerprint[]> {
  const rows = new Map<string, TemplateFingerprint>();
  for (let offset = 0; ;) {
    const live = await liveRpc('ui_list_resource_v1', {
      p_resource: 'workflow_templates',
      p_filters: {},
      p_limit: TEMPLATE_PAGE_SIZE,
      p_offset: offset,
      p_sort: { key: 'created_at', direction: 'desc' },
    });
    if (!live) break;
    const page = normalizeLiveListResult<TemplateFingerprint>(live.data, 0, TEMPLATE_PAGE_SIZE);
    page.rows.forEach((row) => rows.set(row.id, row));
    offset += page.rows.length;
    if (offset >= page.total) return [...rows.values()];
    if (!page.rows.length) throw new Error('workflow_templates list ended before its total');
  }
  const seeded = await ui_list_resource_v1<TemplateFingerprint & { steps?: unknown }>('workflow_templates', {
    page_size: 1000,
  });
  return seeded.rows.map(({ steps, ...row }) => ({ ...row, steps_checksum: seedChecksum(steps) }));
}

/** Templates whose steps are the same, largest group first. */
export function groupSameSteps(templates: TemplateFingerprint[]): TemplateFingerprint[][] {
  const groups = new Map<string, TemplateFingerprint[]>();
  for (const template of templates) {
    if (!template.steps_checksum) continue;
    groups.set(template.steps_checksum, [...(groups.get(template.steps_checksum) ?? []), template]);
  }
  return [...groups.values()].filter((group) => group.length > 1).sort((a, b) => b.length - a.length);
}
