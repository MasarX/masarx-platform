// tenants.ts: tenant lifecycle, support access and account export. Live mode calls the
// `api` RPCs; seed mode keeps the same shapes in memory.
import { liveRpc, looksLikeUuid, seed, sleep } from '../data-source';
import { getSupabaseClient } from '../supabase';

export type TenantStatus = 'active' | 'suspended' | 'closing' | 'closed' | 'erased';
export type TenantHealth = 'good' | 'attention' | 'blocked';
export type TenantAction =
  'suspend' | 'reactivate' | 'schedule_closure' | 'cancel_closure' | 'close' | 'erase';

export interface TenantRow extends Record<string, unknown> {
  id: string;
  name: string;
  slug: string | null;
  lifecycle_status: TenantStatus;
  lifecycle_reason: string | null;
  lifecycle_changed_at: string | null;
  closure_scheduled_for: string | null;
  billing_status: string | null;
  created_at: string;
  is_own_organization: boolean;
  active_users: number;
  last_activity_at: string | null;
  shipments_30d: number;
  shipments_prev_30d: number;
  open_exceptions: number;
  failed_webhooks_7d: number;
  failed_runs_7d: number;
  health: TenantHealth;
  support_session_active: boolean;
}

export interface SupportSession extends Record<string, unknown> {
  id: string;
  on_behalf_of_user_id?: string | null;
  organization_id: string;
  organization_name: string;
  staff_name: string | null;
  reason: string;
  /** False for a visit that may only look. */
  allow_changes: boolean;
  requested_resource_scopes?: string[];
  started_at: string;
  expires_at: string;
  ended_at: string | null;
  ended_by_name: string | null;
  status: 'active' | 'ended' | 'expired';
  can_end: boolean;
}

export interface TenantSupportAlert {
  active: boolean;
  session_id?: string;
  staff_name?: string;
  reason?: string;
  expires_at?: string;
}

export interface TenantHistoryEntry {
  id: string;
  at: string;
  action: string;
  reason: string | null;
  actor_name: string | null;
}

export interface TenantDetail {
  tenant: TenantRow;
  allowed_actions: string[];
  history: TenantHistoryEntry[];
  sessions: SupportSession[];
  support_session_max_minutes: number;
  admins: Array<{ name: string | null; email: string | null }>;
}

export interface TenantAccount {
  tenant: Pick<TenantRow, 'id' | 'name' | 'lifecycle_status' | 'created_at' | 'closure_scheduled_for'>;
  closure_notice_days: number;
  can_manage: boolean;
  datasets: Array<{ key: string; rows: number }>;
  sessions: SupportSession[];
  last_export_at: string | null;
}

export interface TenantLifecycleArgs {
  organization_id: string;
  action: TenantAction;
  reason: string;
  confirm_name?: string;
}

export interface TenantLifecycleResult {
  ok: boolean;
  organization_id: string;
  action: TenantAction;
  lifecycle_status: TenantStatus;
  closure_scheduled_for: string | null;
  /** False while an erasure still has work left; call again to continue. */
  done: boolean;
  /** Stored files to delete before that next call. */
  files?: StoredFile[] | null;
}

export interface StoredFile {
  bucket: string;
  name: string;
}

export interface ExportPage {
  rows: Array<Record<string, unknown>>;
  next: string | null;
}

async function callOrSeed<T>(
  rpcName: string,
  args: Record<string, unknown> | undefined,
  seeded: () => T,
): Promise<T> {
  const live = await liveRpc<T>(rpcName, args);
  if (live) {
    if (!live.data) throw new Error(`${rpcName} returned no data`);
    return live.data;
  }
  await sleep(30);
  return structuredClone(seeded());
}

// ---------- Seed state ----------

const DAY = 86_400_000;
const NOTICE_DAYS = 30;
const SEED_USER = 'Demo Operator';
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const ahead = (ms: number) => new Date(Date.now() + ms).toISOString();

export interface SupportRequest {
  id: string;
  mine: boolean;
  staff_name: string;
  on_behalf_of_user_id?: string | null;
  reason: string;
  minutes: number;
  allow_changes: boolean;
  ticket_reference: string;
  status: 'pending' | 'approved';
}

interface SeedState {
  requests: Record<string, SupportRequest[]>;
  tenants: TenantRow[];
  sessions: SupportSession[];
  history: Record<string, TenantHistoryEntry[]>;
  lastExportAt: string | null;
}

function buildSeed(): SeedState {
  const organizations = (seed.organizations ?? []) as Array<Record<string, unknown>>;
  const tenants = organizations.map((row, index): TenantRow => {
    const billing = String(row.billing_status ?? 'active');
    const failed = index === 1 ? 7 : 0;
    return {
      id: String(row.id),
      name: String(row.name),
      slug: typeof row.slug === 'string' ? row.slug : null,
      lifecycle_status: 'active',
      lifecycle_reason: null,
      lifecycle_changed_at: null,
      closure_scheduled_for: null,
      billing_status: billing,
      created_at: typeof row.created_at === 'string' ? row.created_at : ago(200 * DAY),
      is_own_organization: index === 0,
      active_users: 24 - index * 9,
      last_activity_at: ago((index + 1) * 600_000),
      shipments_30d: 4820 - index * 1900,
      shipments_prev_30d: 4510 - index * 1200,
      open_exceptions: index * 12,
      failed_webhooks_7d: failed,
      failed_runs_7d: index,
      health: billing === 'suspended' ? 'blocked' : failed ? 'attention' : 'good',
      support_session_active: false,
    };
  });
  const base = tenants[0];
  if (base) {
    tenants.push({
      ...base,
      id: 'org_seed_paused',
      name: 'Najd Couriers',
      slug: 'najd-couriers',
      lifecycle_status: 'suspended',
      lifecycle_reason: 'Contract under review',
      lifecycle_changed_at: ago(3 * DAY),
      is_own_organization: false,
      active_users: 5,
      last_activity_at: ago(3 * DAY),
      shipments_30d: 210,
      shipments_prev_30d: 640,
      health: 'blocked',
    });
  }
  const second = tenants[1];
  return {
    tenants,
    requests: {},
    sessions: second
      ? [
          {
            id: 'sup_seed_1',
            organization_id: second.id,
            organization_name: second.name,
            staff_name: SEED_USER,
            reason: 'Webhook deliveries failing',
            allow_changes: false,
            started_at: ago(2 * DAY),
            expires_at: ago(2 * DAY - 3_600_000),
            ended_at: ago(2 * DAY - 1_800_000),
            ended_by_name: SEED_USER,
            status: 'ended',
            can_end: false,
          },
        ]
      : [],
    history: {
      org_seed_paused: [
        {
          id: 'his_seed_1',
          at: ago(3 * DAY),
          action: 'suspend',
          reason: 'Contract under review',
          actor_name: SEED_USER,
        },
      ],
    },
    lastExportAt: null,
  };
}

let seedState: SeedState | null = null;
const demo = () => (seedState ??= buildSeed());

/** Tests start from the same seed rows. */
export function resetTenantSeed(): void {
  seedState = null;
}

function seedTenant(id: string): TenantRow {
  const tenant = demo().tenants.find((row) => row.id === id);
  if (!tenant) throw new Error('organization not found');
  return tenant;
}

function seedSessions(organizationId?: string | null): SupportSession[] {
  const now = Date.now();
  for (const session of demo().sessions) {
    if (session.status === 'active' && Date.parse(session.expires_at) <= now) {
      session.status = 'expired';
      session.can_end = false;
    }
  }
  return demo().sessions.filter((row) => !organizationId || row.organization_id === organizationId);
}

const SEED_ACTIONS: Record<TenantStatus, string[]> = {
  active: ['support_access', 'suspend', 'schedule_closure'],
  suspended: ['support_access', 'reactivate', 'schedule_closure'],
  closing: ['support_access', 'cancel_closure', 'suspend', 'close'],
  closed: ['erase'],
  erased: [],
};

const SEED_RESULT: Record<TenantAction, TenantStatus> = {
  suspend: 'suspended',
  reactivate: 'active',
  schedule_closure: 'closing',
  cancel_closure: 'active',
  close: 'closed',
  erase: 'erased',
};

const SEED_DATASETS: Array<[key: string, resource: string]> = [
  ['organization', 'organizations'],
  ['users', 'users'],
  ['clients', 'clients'],
  ['senders', 'senders'],
  ['recipients', 'recipients'],
  ['shipments', 'shipments'],
  ['support_cases', 'support_cases'],
];

function seedDataset(key: string): Array<Record<string, unknown>> {
  const own = demo().tenants[0]?.id;
  const resource = SEED_DATASETS.find(([name]) => name === key)?.[1];
  const rows = resource ? (seed as Record<string, unknown>)[resource] : null;
  if (!Array.isArray(rows)) return [];
  return (rows as Array<Record<string, unknown>>).filter((row) =>
    key === 'organization'
      ? row.id === own
      : row.organization_id === undefined || row.organization_id === own,
  );
}

// ---------- RPCs ----------

export function ui_platform_tenants_v1(): Promise<{ generated_at: string; tenants: TenantRow[] }> {
  return callOrSeed('ui_platform_tenants_v1', undefined, () => {
    const active = new Set(
      seedSessions()
        .filter((row) => row.status === 'active')
        .map((row) => row.organization_id),
    );
    return {
      generated_at: new Date().toISOString(),
      tenants: demo().tenants.map((row) => ({ ...row, support_session_active: active.has(row.id) })),
    };
  });
}

export function ui_tenant_support_alert_v1(): Promise<TenantSupportAlert> {
  return callOrSeed('ui_tenant_support_alert_v1', undefined, () => ({ active: false }));
}

export function support_access_revoke_v1(
  organizationId: string,
): Promise<{ ok: boolean; sessions_ended: number }> {
  return callOrSeed('support_access_revoke_v1', { p_organization_id: organizationId }, () => ({
    ok: true,
    sessions_ended: 0,
  }));
}

export function ui_platform_tenant_detail_v1(organizationId: string): Promise<TenantDetail> {
  return callOrSeed('ui_platform_tenant_detail_v1', { p_organization_id: organizationId }, () => {
    const tenant = seedTenant(organizationId);
    return {
      tenant,
      allowed_actions: tenant.is_own_organization ? [] : SEED_ACTIONS[tenant.lifecycle_status],
      history: demo().history[organizationId] ?? [],
      sessions: seedSessions(organizationId),
      support_session_max_minutes: 240,
      admins: [{ name: 'Demo Admin', email: 'admin@example.test' }],
    };
  });
}

export function tenant_lifecycle_change_v1(args: TenantLifecycleArgs): Promise<TenantLifecycleResult> {
  return callOrSeed('tenant_lifecycle_change_v1', { p_args: args }, () => {
    const tenant = seedTenant(args.organization_id);
    tenant.lifecycle_status = SEED_RESULT[args.action];
    tenant.lifecycle_reason = args.reason;
    tenant.lifecycle_changed_at = new Date().toISOString();
    tenant.closure_scheduled_for = args.action === 'schedule_closure' ? ahead(NOTICE_DAYS * DAY) : null;
    tenant.health =
      tenant.lifecycle_status === 'active' || tenant.lifecycle_status === 'closing' ? 'good' : 'blocked';
    const history = (demo().history[tenant.id] ??= []);
    history.unshift({
      id: `his_${history.length + 1}_${tenant.id}`,
      at: tenant.lifecycle_changed_at,
      action: args.action,
      reason: args.reason,
      actor_name: SEED_USER,
    });
    return {
      ok: true,
      organization_id: tenant.id,
      action: args.action,
      lifecycle_status: tenant.lifecycle_status,
      closure_scheduled_for: tenant.closure_scheduled_for,
      done: true,
    };
  });
}

/** Deletes stored files. The server lets staff delete only the files it listed for a running erasure. */
export async function deleteTenantFiles(files: StoredFile[]): Promise<void> {
  const client = getSupabaseClient();
  if (!client) throw new Error('Deleting files needs a signed-in session');
  for (const bucket of new Set(files.map((file) => file.bucket))) {
    const names = files.filter((file) => file.bucket === bucket).map((file) => file.name);
    const { data, error } = await client.storage.from(bucket).remove(names);
    if (error) throw error;
    // A refused file is left out of the answer without an error. Without this check the erasure would never end.
    if (!data?.length) throw new Error(`No file was deleted from ${bucket}`);
  }
}

export function ui_support_requests_v1(organizationId: string): Promise<SupportRequest[]> {
  return callOrSeed(
    'ui_support_requests_v1',
    { p_organization_id: organizationId },
    () => demo().requests[organizationId] ?? [],
  );
}

export function support_access_request_v1(
  args: Pick<SupportRequest, 'reason' | 'minutes' | 'allow_changes' | 'ticket_reference'> & {
    organization_id: string;
  },
) {
  const resource_scopes = args.allow_changes ? ['support.read', 'support.write'] : ['support.read'];
  return callOrSeed('support_access_request_v1', { p_args: { ...args, resource_scopes } }, () => {
    const request_id = crypto.randomUUID();
    demo().requests[args.organization_id] = [
      { ...args, id: request_id, status: 'pending', mine: true, staff_name: SEED_USER },
    ];
    return { ok: true, request_id };
  });
}

function isMemberId(value: unknown): value is string {
  return typeof value === 'string' && looksLikeUuid(value);
}

// Older servers and seed requests omit the member. Only an absent field or null means plain access.
export function validSupportIdentity(request: SupportRequest): boolean {
  const member = request.on_behalf_of_user_id;
  return !Object.hasOwn(request, 'on_behalf_of_user_id') || member === null || isMemberId(member);
}

export async function support_access_approve_v1(id: string, member?: string) {
  if (member !== undefined && !isMemberId(member)) throw new Error('support_identity_mismatch');
  const args =
    member === undefined ? { p_request_id: id } : { p_request_id: id, p_on_behalf_of_user_id: member };
  const result = await callOrSeed('support_access_approve_v1', args, () => {
    const request = Object.values(demo().requests)
      .flat()
      .find((row) => row.id === id);
    if (!request || request.mine) throw new Error('support_access_request_not_pending');
    if ((request.on_behalf_of_user_id ?? undefined) !== member) throw new Error('support_identity_mismatch');
    request.status = 'approved';
    return { ok: true };
  });
  if (result.ok !== true) throw new Error('support_access_approval_denied');
  return result;
}

export async function support_access_start_approved_v1(id: string, member: string) {
  if (!isMemberId(member)) throw new Error('support_identity_mismatch');
  // The server starts this exact approval with its immutable member. Never retry as a plain visit.
  const result = await liveRpc<{ ok: boolean; request_id: string; session: SupportSession }>(
    'support_access_start_approved_v1',
    { p_request_id: id },
  );
  const data = result?.data;
  if (
    data?.ok !== true ||
    data.request_id !== id ||
    !data.session?.id ||
    data.session.on_behalf_of_user_id !== member
  ) {
    throw new Error('support_identity_mismatch');
  }
  return data;
}

export async function support_access_start_v1(args: {
  organization_id: string;
  reason: string;
  minutes: number;
  allow_changes: boolean;
}): Promise<{ ok: boolean; session: SupportSession }> {
  const result = await callOrSeed('support_access_start_v1', { p_args: args }, () => {
    const session: SupportSession = {
      id: `sup_${demo().sessions.length + 1}`,
      organization_id: args.organization_id,
      organization_name: seedTenant(args.organization_id).name,
      staff_name: SEED_USER,
      reason: args.reason,
      allow_changes: args.allow_changes,
      started_at: new Date().toISOString(),
      expires_at: ahead(args.minutes * 60_000),
      ended_at: null,
      ended_by_name: null,
      status: 'active',
      can_end: true,
    };
    demo().sessions.unshift(session);
    return { ok: true, session };
  });
  if (result.ok !== true || !result.session?.id || result.session.on_behalf_of_user_id != null) {
    throw new Error('support_access_start_denied');
  }
  return result;
}

export function support_access_end_v1(sessionId: string): Promise<{ ok: boolean; session: SupportSession }> {
  return callOrSeed('support_access_end_v1', { p_session_id: sessionId }, () => {
    const session = demo().sessions.find((row) => row.id === sessionId);
    if (!session) throw new Error('support session not found');
    Object.assign(session, {
      ended_at: new Date().toISOString(),
      ended_by_name: SEED_USER,
      status: 'ended',
      can_end: false,
    });
    return { ok: true, session };
  });
}

export function ui_support_access_sessions_v1(
  organizationId: string | null = null,
): Promise<{ sessions: SupportSession[] }> {
  return callOrSeed('ui_support_access_sessions_v1', { p_organization_id: organizationId }, () => ({
    sessions: seedSessions(organizationId),
  }));
}

export function ui_tenant_account_v1(): Promise<TenantAccount> {
  return callOrSeed('ui_tenant_account_v1', undefined, () => {
    const tenant = demo().tenants[0];
    if (!tenant) throw new Error('organization not found');
    return {
      tenant,
      closure_notice_days: NOTICE_DAYS,
      can_manage: true,
      datasets: SEED_DATASETS.map(([key]) => ({ key, rows: seedDataset(key).length })),
      sessions: seedSessions(tenant.id),
      last_export_at: demo().lastExportAt,
    };
  });
}

export function tenant_export_page_v1(
  dataset: string,
  after: string | null,
  limit: number,
): Promise<ExportPage> {
  return callOrSeed('tenant_export_page_v1', { p_dataset: dataset, p_after: after, p_limit: limit }, () => {
    const rows = seedDataset(dataset);
    const start = after ? rows.findIndex((row) => row.id === after) + 1 : 0;
    const page = rows.slice(start, start + limit);
    demo().lastExportAt = new Date().toISOString();
    return { rows: page, next: start + limit < rows.length ? String(page.at(-1)?.id ?? '') || null : null };
  });
}
