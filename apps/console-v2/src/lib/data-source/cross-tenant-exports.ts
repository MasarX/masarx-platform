import { firstRpcRow, liveRpc, looksLikeUuid, resolve_resource_download_url_v1, seed } from '../data-source';
export const EXPORT_DATASETS = [
  'organization',
  'users',
  'clients',
  'senders',
  'recipients',
  'addresses',
  'shipments',
  'scan_events',
  'tasks',
  'route_runs',
  'support_cases',
  'billing_invoices',
] as const;
export type ExportDataset = (typeof EXPORT_DATASETS)[number];
export type RedactionPolicy = 'standard' | 'strict';
export type ExportJobStatus = 'queued' | 'processing' | 'ready' | 'cancelled' | 'failed' | 'expired';
export interface ExportRequest {
  tenant_ids: string[];
  datasets: ExportDataset[];
  redaction_policy: RedactionPolicy;
  ticket_reference: string;
  reason: string;
}
export interface CrossTenantExportJob extends ExportRequest {
  id: string;
  status: ExportJobStatus;
  tenant_names: string[];
  row_count: number;
  artifact_expires_at: string | null;
  created_at: string;
  cancelled_at: string | null;
}
const jobs: CrossTenantExportJob[] = [];
export function resetCrossTenantExportSeed(): void {
  jobs.length = 0;
}
function normalizeJob(value: unknown): CrossTenantExportJob {
  const row = firstRpcRow<CrossTenantExportJob>(value);
  if (
    !row?.id ||
    !row.status ||
    !Array.isArray(row.tenant_ids) ||
    !Array.isArray(row.tenant_names) ||
    !Array.isArray(row.datasets) ||
    !['standard', 'strict'].includes(row.redaction_policy)
  )
    throw new Error('platform export returned an invalid job');
  return { ...row, row_count: Number(row.row_count ?? 0) };
}
export async function listCrossTenantExportJobs(): Promise<CrossTenantExportJob[]> {
  const live = await liveRpc<{ jobs?: unknown[] }>('ui_platform_export_jobs_v1');
  if (live) return (live.data?.jobs ?? []).map(normalizeJob);
  return structuredClone(jobs);
}
export async function enqueueCrossTenantExport(request: ExportRequest): Promise<CrossTenantExportJob> {
  const live = await liveRpc('platform_export_enqueue_v1', { p_args: request });
  if (live) return normalizeJob(live.data);
  if (!request.tenant_ids.length || !request.datasets.length) throw new Error('selection_required');
  const organizations = (seed.organizations ?? []) as Array<{ id: string; name: string }>;
  const names = new Map(organizations.map(({ id, name }) => [id, name]));
  const job: CrossTenantExportJob = {
    ...structuredClone(request),
    id: `export_seed_${jobs.length + 1}`,
    status: 'queued',
    ticket_reference: request.ticket_reference.trim(),
    reason: request.reason.trim(),
    tenant_names: request.tenant_ids.map((id) => names.get(id) ?? id),
    row_count: 0,
    artifact_expires_at: null,
    created_at: new Date().toISOString(),
    cancelled_at: null,
  };
  jobs.unshift(job);
  return structuredClone(job);
}
export async function cancelCrossTenantExport(jobId: string): Promise<CrossTenantExportJob> {
  const live = await liveRpc('platform_export_cancel_v1', { p_args: { job_id: jobId } });
  if (live) return normalizeJob(live.data);
  const job = jobs.find((row) => row.id === jobId);
  if (!job) throw new Error('export_job_not_found');
  if (!['queued', 'processing'].includes(job.status)) throw new Error('export_job_not_cancellable');
  job.status = 'cancelled';
  job.cancelled_at = new Date().toISOString();
  return structuredClone(job);
}
export async function getCrossTenantExportUrl(jobId: string): Promise<string> {
  if (!looksLikeUuid(jobId)) throw new Error('invalid_export_job_id');
  const { url } = await resolve_resource_download_url_v1({ resource: 'platform_export', id: jobId });
  return url;
}
