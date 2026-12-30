import { useMemo, useState, type FormEvent } from 'react';
import { Button } from '@/components/Button';
import { Chip, type ChipKind } from '@/components/Chip';
import { PageHeader } from '@/components/PageHeader';
import { StateView } from '@/components/StateView';
import { pushToast } from '@/components/toastStore';
import { CAP } from '@/lib/capabilities';
import {
  useCancelCrossTenantExport,
  useCrossTenantExportJobs,
  useEnqueueCrossTenantExport,
} from '@/lib/cross-tenant-export-queries';
import {
  EXPORT_DATASETS,
  getCrossTenantExportArtifact,
  type CrossTenantExportJob,
  type ExportDataset,
  type RedactionPolicy,
} from '@/lib/data-source/cross-tenant-exports';
import { useI18n } from '@/lib/i18n';
import { useCapability, useIdentity } from '@/lib/identity';
import { usePlatformTenants } from '@/lib/tenant-queries';
const STATUS_KIND: Record<string, ChipKind> = {
  queued: 'info',
  processing: 'warn',
  ready: 'good',
  cancelled: 'neutral',
  failed: 'danger',
  expired: 'neutral',
};
function JobStatus({ status }: { status: string }) {
  const { t } = useI18n();
  return (
    <Chip
      size="xs"
      kind={STATUS_KIND[status] ?? 'neutral'}
      label={t(`platformExports.status.${status}`, status)}
    />
  );
}
function ExportRequestForm({
  tenantRows,
  onCreated,
}: {
  tenantRows: Array<{ id: string; name: string }>;
  onCreated: () => void;
}) {
  const { t } = useI18n();
  const [tenantIds, setTenantIds] = useState<string[]>([]);
  const [datasets, setDatasets] = useState<ExportDataset[]>([]);
  const [policy, setPolicy] = useState<RedactionPolicy>('standard');
  const [ticket, setTicket] = useState('');
  const [reason, setReason] = useState('');
  const enqueue = useEnqueueCrossTenantExport();
  const toggle = <T extends string>(value: T, values: T[], setValues: (next: T[]) => void) =>
    setValues(values.includes(value) ? values.filter((item) => item !== value) : [...values, value]);
  const ready = tenantIds.length > 0 && datasets.length > 0 && ticket.trim() !== '' && reason.trim() !== '';
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!ready || enqueue.isPending) return;
    try {
      await enqueue.mutateAsync({
        tenant_ids: tenantIds,
        datasets,
        redaction_policy: policy,
        ticket_reference: ticket,
        reason,
      });
      setTenantIds([]);
      setDatasets([]);
      setTicket('');
      setReason('');
      pushToast(t('platformExports.created'), 'good');
      onCreated();
    } catch {
      pushToast(t('platformExports.createFailed'), 'danger');
    }
  };
  return (
    <form
      className="card export-request"
      onSubmit={(event) => void submit(event)}
      data-testid="cross-tenant-export-form"
    >
      <div className="tenant-card__head">
        <h2 className="tenant-card__title">{t('platformExports.newTitle')}</h2>
        <span className="tenant-note">{t('platformExports.asyncHint')}</span>
      </div>
      <fieldset>
        <legend>{t('platformExports.tenants')}</legend>
        <div className="export-checklist">
          {tenantRows.map((tenant) => (
            <label key={tenant.id}>
              <input
                type="checkbox"
                checked={tenantIds.includes(tenant.id)}
                onChange={() => toggle(tenant.id, tenantIds, setTenantIds)}
              />{' '}
              <bdi>{tenant.name}</bdi>
            </label>
          ))}
        </div>
      </fieldset>
      <fieldset>
        <legend>{t('platformExports.datasets')}</legend>
        <div className="export-checklist export-checklist--datasets">
          {EXPORT_DATASETS.map((dataset) => (
            <label key={dataset}>
              <input
                type="checkbox"
                checked={datasets.includes(dataset)}
                onChange={() => toggle(dataset, datasets, setDatasets)}
              />{' '}
              {t(`platformExports.dataset.${dataset}`, dataset)}
            </label>
          ))}
        </div>
      </fieldset>
      <div className="export-fields">
        <label className="field">
          <span className="field__label">{t('platformExports.policy')}</span>
          <select value={policy} onChange={(event) => setPolicy(event.target.value as RedactionPolicy)}>
            <option value="standard">{t('platformExports.policies.standard')}</option>
            <option value="strict">{t('platformExports.policies.strict')}</option>
          </select>
        </label>
        <label className="field">
          <span className="field__label">{t('platformExports.ticket')}</span>
          <input value={ticket} onChange={(event) => setTicket(event.target.value)} required />
        </label>
      </div>
      <label className="field">
        <span className="field__label">{t('platformExports.reason')}</span>
        <textarea value={reason} onChange={(event) => setReason(event.target.value)} rows={3} required />
      </label>
      <details>
        <summary>{t('platformExports.policyDetails')}</summary>
        <p className="tenant-note">{t(`platformExports.policyHelp.${policy}`)}</p>
      </details>
      <div className="tenant-actions tenant-actions--end">
        <Button
          type="submit"
          kind="primary"
          label={t('platformExports.create')}
          disabled={!ready || enqueue.isPending}
        />
      </div>
    </form>
  );
}
function JobRow({ job }: { job: CrossTenantExportJob }) {
  const { t, fmtDateTime, fmtNumber } = useI18n();
  const cancel = useCancelCrossTenantExport();
  const [downloadError, setDownloadError] = useState(false);
  const canCancel = job.status === 'queued' || job.status === 'processing';
  const download = async () => {
    try {
      const artifact = await getCrossTenantExportArtifact(job.id);
      if (artifact.signed_url) {
        const link = document.createElement('a');
        link.href = artifact.signed_url;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.click();
      }
    } catch {
      setDownloadError(true);
    }
  };
  return (
    <li className="export-job" data-testid={`export-job-${job.id}`}>
      <div className="export-job__head">
        <strong>{job.ticket_reference}</strong>
        <JobStatus status={job.status} />
      </div>
      <div className="export-job__meta">
        <bdi>{job.tenant_names.join(' · ')}</bdi>
        <span>
          {job.datasets.length} {t('platformExports.datasets').toLowerCase()}
        </span>
        <span>{t(`platformExports.policies.${job.redaction_policy}`)}</span>
      </div>
      <div className="export-job__meta">
        <bdi>{job.reason}</bdi>
        <span>{fmtDateTime(job.created_at)}</span>
        {job.row_count ? (
          <span>
            {fmtNumber(job.row_count)} {t('platformExports.rows')}
          </span>
        ) : null}
      </div>
      {job.artifact_expires_at ? (
        <div className="export-job__meta">
          <span>
            {t('platformExports.expires')} <bdi>{fmtDateTime(job.artifact_expires_at)}</bdi>
          </span>
        </div>
      ) : null}
      {downloadError ? (
        <p className="tenant-error" role="alert">
          {t('platformExports.downloadFailed')}
        </p>
      ) : null}
      <div className="tenant-actions tenant-actions--end">
        {job.status === 'ready' ? (
          <Button
            size="sm"
            label={t('platformExports.download')}
            onClick={() => void download()}
            capability={CAP.ORGANIZATIONS_READ}
          />
        ) : null}
        {canCancel ? (
          <Button
            size="sm"
            kind="danger"
            label={t('platformExports.cancel')}
            disabled={cancel.isPending}
            onClick={() => void cancel.mutateAsync({ jobId: job.id })}
            capability={CAP.ORGANIZATIONS_READ}
          />
        ) : null}
      </div>
    </li>
  );
}
export function CrossTenantExportsModule() {
  const { t } = useI18n();
  const { isPlatformUser } = useIdentity();
  const canRead = useCapability(CAP.ORGANIZATIONS_READ);
  const allowed = canRead && isPlatformUser();
  const tenants = usePlatformTenants(allowed);
  const jobs = useCrossTenantExportJobs(allowed);
  const tenantRows = useMemo(
    () => (tenants.data?.tenants ?? []).map((row) => ({ id: row.id, name: row.name })),
    [tenants.data],
  );
  return (
    <div className="page export-page" data-testid="cross-tenant-exports-page">
      <PageHeader
        eyebrow={t('platformExports.eyebrow')}
        titleAccent={t('platformExports.title')}
        titlePlain=""
      />
      {!allowed ? (
        <StateView
          kind="denied"
          capability={canRead ? undefined : CAP.ORGANIZATIONS_READ}
          hint={t('platformExports.platformOnly')}
        />
      ) : tenants.isLoading || jobs.isLoading ? (
        <StateView kind="loading" />
      ) : tenants.isError || jobs.isError ? (
        <StateView
          kind="error"
          title={t('platformExports.loadFailed')}
          onRetry={() => {
            void tenants.refetch();
            void jobs.refetch();
          }}
        />
      ) : (
        <>
          <ExportRequestForm tenantRows={tenantRows} onCreated={() => void jobs.refetch()} />
          <section className="card export-jobs" aria-labelledby="export-jobs-heading">
            <div className="tenant-card__head">
              <h2 className="tenant-card__title" id="export-jobs-heading">
                {t('platformExports.jobsTitle')}
              </h2>
              <span className="tenant-note">{t('platformExports.auditHint')}</span>
            </div>
            <ul className="tenant-list">
              {(jobs.data ?? []).map((job) => (
                <JobRow key={job.id} job={job} />
              ))}
            </ul>
            {!(jobs.data ?? []).length ? <p className="tenant-note">{t('platformExports.empty')}</p> : null}
          </section>
        </>
      )}
    </div>
  );
}
