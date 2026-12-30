import { liveRpc, seed, sleep } from '../data-source';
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
export interface CrossTenantExportJob extends Record<string, unknown> {
  id: string;
  status: ExportJobStatus;
  ticket_reference: string;
  reason: string;
  redaction_policy: RedactionPolicy;
  tenant_ids: string[];
  tenant_names: string[];
  datasets: ExportDataset[];
  row_count: number;
  artifact_expires_at: string | null;
  created_at: string;
  started_at: string | null;
  completed_at: string | null;
  cancelled_at: string | null;
}
export interface ExportRequest {
  tenant_ids: string[];
  datasets: ExportDataset[];
  redaction_policy: RedactionPolicy;
  ticket_reference: string;
  reason: string;
}
export interface ExportArtifact {
  job_id: string;
  bucket: string;
  key: string;
  expires_at: string;
  signed_url?: string;
}
interface SeedExportState {
  jobs: CrossTenantExportJob[];
  nextId: number;
}
let state: SeedExportState | null = null;
const demo = (): SeedExportState => (state ??= { jobs: [], nextId: 1 });
export function resetCrossTenantExportSeed(): void {
  state = null;
}
function normalizeJob(value: unknown): CrossTenantExportJob {
  if (!value || typeof value !== 'object') throw new Error('platform export returned no job');
  const row = value as Record<string, unknown>;
  return {
    id: String(row.id),
    status: String(row.status) as ExportJobStatus,
    ticket_reference: String(row.ticket_reference ?? ''),
    reason: String(row.reason ?? ''),
    redaction_policy: String(row.redaction_policy ?? 'standard') as RedactionPolicy,
    tenant_ids: Array.isArray(row.tenant_ids) ? row.tenant_ids.map(String) : [],
    tenant_names: Array.isArray(row.tenant_names) ? row.tenant_names.map(String) : [],
    datasets: Array.isArray(row.datasets) ? (row.datasets.map(String) as ExportDataset[]) : [],
    row_count: Number(row.row_count ?? 0),
    artifact_expires_at: typeof row.artifact_expires_at === 'string' ? row.artifact_expires_at : null,
    created_at: String(row.created_at ?? new Date().toISOString()),
    started_at: typeof row.started_at === 'string' ? row.started_at : null,
    completed_at: typeof row.completed_at === 'string' ? row.completed_at : null,
    cancelled_at: typeof row.cancelled_at === 'string' ? row.cancelled_at : null,
  };
}
function seededJob(request: ExportRequest, status: ExportJobStatus = 'queued'): CrossTenantExportJob {
  const organizations = (seed.organizations ?? []) as Array<Record<string, unknown>>;
  const names = request.tenant_ids.map((id) =>
    String(organizations.find((row) => row.id === id)?.name ?? id),
  );
  return {
    id: `export_seed_${demo().nextId++}`,
    status,
    ticket_reference: request.ticket_reference.trim(),
    reason: request.reason.trim(),
    redaction_policy: request.redaction_policy,
    tenant_ids: [...request.tenant_ids],
    tenant_names: names,
    datasets: [...request.datasets],
    row_count: 0,
    artifact_expires_at: null,
    created_at: new Date().toISOString(),
    started_at: null,
    completed_at: null,
    cancelled_at: null,
  };
}
export async function listCrossTenantExportJobs(): Promise<CrossTenantExportJob[]> {
  const live = await liveRpc<{ jobs?: unknown[] }>('ui_platform_export_jobs_v1');
  if (live) return (live.data?.jobs ?? []).map(normalizeJob);
  await sleep(40);
  return demo().jobs.map((job) => ({
    ...job,
    tenant_ids: [...job.tenant_ids],
    tenant_names: [...job.tenant_names],
    datasets: [...job.datasets],
  }));
}
export async function enqueueCrossTenantExport(request: ExportRequest): Promise<CrossTenantExportJob> {
  const live = await liveRpc('platform_export_enqueue_v1', { p_args: request });
  if (live) return normalizeJob(live.data);
  await sleep(60);
  if (!request.tenant_ids.length || !request.datasets.length) throw new Error('selection_required');
  const job = seededJob(request);
  demo().jobs.unshift(job);
  return { ...job };
}
export async function cancelCrossTenantExport(
  jobId: string,
  reason = 'Cancelled by platform staff',
): Promise<CrossTenantExportJob> {
  const live = await liveRpc('platform_export_cancel_v1', { p_args: { job_id: jobId, reason } });
  if (live) return normalizeJob(live.data);
  await sleep(40);
  const job = demo().jobs.find((row) => row.id === jobId);
  if (!job) throw new Error('export_job_not_found');
  if (!['queued', 'processing'].includes(job.status)) throw new Error('export_job_not_cancellable');
  job.status = 'cancelled';
  job.cancelled_at = new Date().toISOString();
  return { ...job };
}
export async function getCrossTenantExportArtifact(jobId: string): Promise<ExportArtifact> {
  const live = await liveRpc<ExportArtifact>('platform_export_download_v1', { p_job_id: jobId });
  if (live?.data) {
    if (live.data.signed_url) return live.data;
    const client = getSupabaseClient();
    const seconds = Math.ceil((Date.parse(live.data.expires_at) - Date.now()) / 1000);
    if (!client || !Number.isFinite(seconds) || seconds < 1) throw new Error('export_artifact_expired');
    const { data, error } = await client.storage
      .from(live.data.bucket)
      .createSignedUrl(live.data.key, seconds);
    if (error || !data?.signedUrl) throw error ?? new Error('export_artifact_signing_failed');
    return { ...live.data, signed_url: data.signedUrl };
  }
  await sleep(30);
  const job = demo().jobs.find((row) => row.id === jobId);
  if (!job || job.status !== 'ready' || !job.artifact_expires_at)
    throw new Error('export_artifact_unavailable');
  return {
    job_id: jobId,
    bucket: 'platform-exports',
    key: `platform-exports/${jobId}/export.zip`,
    expires_at: job.artifact_expires_at,
    signed_url: `https://example.test/${jobId}`,
  };
}
