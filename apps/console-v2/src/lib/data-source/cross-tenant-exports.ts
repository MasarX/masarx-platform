import { firstRpcRow, liveRpc, seed } from '../data-source';
import { getSupabaseClient } from '../supabase';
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
interface ExportArtifact {
  bucket: string;
  key: string;
  expires_at: string;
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
  const live = await liveRpc<ExportArtifact>('platform_export_download_v1', { p_job_id: jobId });
  const client = getSupabaseClient();
  if (!live?.data || !client) throw new Error('export_artifact_unavailable');
  const { bucket, key, expires_at } = live.data;
  const seconds = Math.floor((Date.parse(expires_at) - Date.now()) / 1000);
  if (!Number.isFinite(seconds) || seconds < 1) throw new Error('export_artifact_expired');
  const { data, error } = await client.storage.from(bucket).createSignedUrl(key, seconds);
  if (error || !data?.signedUrl) throw error ?? new Error('export_artifact_signing_failed');
  return data.signedUrl;
}
