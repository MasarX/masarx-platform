// application-summary.tsx: missing documents and waiting time, for the application list and the top of its panel.
import type { ReactNode } from 'react';
import { Chip } from '@/components/Chip';
import { lookupRow } from '@/lib/api';
import { humanizeToken } from '@/lib/display-text';
import { fill, useI18n } from '@/lib/i18n';
import { applicationDocuments, type ApplicationFacts } from './application-figures';

export function applicationDocumentLabel(type: string): string {
  return lookupRow('driver_application_doc_kind', type)?.label ?? humanizeToken(type);
}

/** "2/3" received, with the number missing in words. */
export function ApplicationDocuments({ application }: { application: ApplicationFacts }) {
  const { t, fmtNumber } = useI18n();
  const { total, missing } = applicationDocuments(application);
  if (total === 0) return <Chip size="xs" kind="warn" label={t('fleetApplications.documents.none')} />;
  return (
    <span className="application-docs">
      <bdi className="mono">{`${fmtNumber(total - missing)}/${fmtNumber(total)}`}</bdi>
      {missing > 0 ? (
        <Chip
          size="xs"
          kind="danger"
          label={fill(t('fleetApplications.documents.missing'), { n: fmtNumber(missing) })}
        />
      ) : null}
    </span>
  );
}

export function ApplicationWait({ days, overdue }: { days: number; overdue: boolean }) {
  const { t, fmtNumber } = useI18n();
  return (
    <Chip
      size="xs"
      kind={overdue ? 'danger' : 'neutral'}
      label={
        days < 1
          ? t('fleetApplications.waitingToday')
          : fmtNumber(days, { style: 'unit', unit: 'day', unitDisplay: 'long' })
      }
    />
  );
}

export function ApplicationSummary({
  application,
  status,
  waitDays,
  overdue,
}: {
  application: ApplicationFacts;
  status: ReactNode;
  waitDays: number | null;
  overdue: boolean;
}) {
  const { t, fmtList, fmtDateTime } = useI18n();
  const { missingTypes } = applicationDocuments(application);
  return (
    <>
      {missingTypes.length > 0 ? (
        <p className="fleet-note fleet-note--danger">
          {fill(t('fleetApplications.documents.missingNote'), {
            docs: fmtList(missingTypes.map(applicationDocumentLabel)),
          })}
        </p>
      ) : null}
      <dl className="driver-summary">
        <div>
          <dt>{t('fleet.status')}</dt>
          <dd>{status}</dd>
        </div>
        <div>
          <dt>{t('fleet.documents')}</dt>
          <dd>
            <ApplicationDocuments application={application} />
          </dd>
        </div>
        <div>
          <dt>{t('fleetApplications.columns.waiting')}</dt>
          <dd>{waitDays == null ? '—' : <ApplicationWait days={waitDays} overdue={overdue} />}</dd>
        </div>
        <div>
          <dt>{t('fleetApplications.columns.submitted')}</dt>
          <dd className="driver-summary__text">
            {application.created_at ? fmtDateTime(application.created_at) : '—'}
          </dd>
        </div>
      </dl>
    </>
  );
}
