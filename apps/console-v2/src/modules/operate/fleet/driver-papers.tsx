// driver-papers.tsx: fleet staff review the identity and vehicle papers drivers send from the app.
import { useEffect, useId, useMemo, useState, type ReactNode } from 'react';
import { Button } from '@/components/Button';
import { Chip, type ChipKind } from '@/components/Chip';
import { DataTable, type DataTableColumn } from '@/components/DataTable';
import { Drawer } from '@/components/Drawer';
import { KvGrid } from '@/components/KvGrid';
import { PageHeader } from '@/components/PageHeader';
import { StateView } from '@/components/StateView';
import { pushToast } from '@/components/toastStore';
import { CAP } from '@/lib/capabilities';
import { fetchDriverPaperFile, type DriverPaper, type PaperState } from '@/lib/data-source/driver-requests';
import { calendarDateInstant, dateInputValueInZone } from '@/lib/date-input';
import { useDriverPapers, useReviewDriverPaper } from '@/lib/driver-requests-queries';
import { fill, useI18n } from '@/lib/i18n';
import { useCapability } from '@/lib/identity';
import { refusalKey } from '@/lib/refusal';
import { isReadDenied } from '@/lib/requests-jobs-queries';

const TEXT = 'driverRequests.papers';
const KINDS = ['idDoc', 'iqamaDoc', 'licenseDoc', 'istimara'];
const TONE: Record<PaperState, ChipKind> = {
  pending: 'warn',
  approved: 'good',
  rejected: 'danger',
  replaced: 'neutral',
};
const REFUSALS = [
  'driver_kyc_reason_required',
  'driver_kyc_expiry_invalid',
  'driver_kyc_own_papers',
  'driver_kyc_already_reviewed',
  'driver_kyc_replaced',
  'driver_kyc_not_found',
];

interface Row extends DriverPaper {
  driver: string;
  paper: string;
  state_label: string;
}

/** The papers of one driver, or of every driver without `driverUserId`. */
export function DriverPapers({ driverUserId }: { driverUserId?: string }) {
  const { t, fmtNumber } = useI18n();
  const canRead = useCapability(CAP.FLEET_READ);
  const query = useDriverPapers(canRead, driverUserId);
  const [openId, setOpenId] = useState<string | null>(null);
  const rows = useMemo<Row[]>(
    () =>
      (query.data?.items ?? []).map((item) => ({
        ...item,
        driver:
          [item.driver_name, item.driver_code].filter(Boolean).join(' · ') ||
          t('driverRequests.unknownDriver'),
        paper: t(`${TEXT}.kind.${KINDS.includes(item.doc_key) ? item.doc_key : 'other'}`),
        state_label: t(`${TEXT}.state.${item.state}`),
      })),
    [query.data, t],
  );
  const selected = rows.find((row) => row.id === openId) ?? null;

  const driverColumn: DataTableColumn<Row> = {
    key: 'driver',
    label: t('driverRequests.driver'),
    sortable: true,
    filterable: true,
    phone: 'name',
    render: (raw) => <bdi>{String(raw)}</bdi>,
  };
  const columns: Array<DataTableColumn<Row>> = [
    ...(driverUserId ? [] : [driverColumn]),
    {
      key: 'paper',
      label: t(`${TEXT}.paper`),
      sortable: true,
      filterable: true,
      phone: driverUserId ? 'name' : 'detail',
    },
    {
      key: 'state_label',
      label: t('driverRequests.status'),
      sortable: true,
      filterable: true,
      phone: 'status',
      render: (raw, row) => <Chip label={String(raw)} kind={TONE[row.state]} size="xs" />,
    },
    { key: 'submitted_at', label: t(`${TEXT}.sent`), format: 'datetime', sortable: true, phone: 'detail' },
    { key: 'reviewed_at', label: t(`${TEXT}.reviewed`), format: 'datetime', sortable: true, phone: 'more' },
    {
      key: 'reviewed_by_name',
      label: t(`${TEXT}.reviewedBy`),
      sortable: true,
      filterable: true,
      phone: 'more',
    },
  ];

  const denied = <StateView kind="denied" capability={CAP.FLEET_READ} hint={t(`${TEXT}.denied`)} />;
  if (!canRead) return denied;
  if (query.isLoading) return <StateView kind="loading" />;
  if (query.error) {
    return isReadDenied(query.error) ? (
      denied
    ) : (
      <StateView kind="error" title={t(`${TEXT}.loadError`)} onRetry={() => void query.refetch()} />
    );
  }
  if (!rows.length)
    return <StateView kind="empty" title={t(`${TEXT}.empty`)} hint={t(`${TEXT}.emptyHint`)} />;
  return (
    <>
      {query.data && query.data.total > rows.length ? (
        <p className="state__hint">
          {fill(t('driverRequests.newest'), {
            shown: fmtNumber(rows.length),
            total: fmtNumber(query.data.total),
          })}
        </p>
      ) : null}
      <DataTable<Row>
        columns={columns}
        rows={rows}
        viewKey={driverUserId ? 'driver_papers_one' : 'driver_papers'}
        onRowClick={(row) => setOpenId(row.id)}
        allowSelection={false}
      />
      {selected ? <PaperDrawer key={selected.id} row={selected} onClose={() => setOpenId(null)} /> : null}
    </>
  );
}

export function DriverPapersPage({ switcher }: { switcher: ReactNode }) {
  const { t } = useI18n();
  return (
    <div className="page">
      <PageHeader
        eyebrow={t('fleet.eyebrow')}
        titlePlain={t(`${TEXT}.title`)}
        actions={[<span key="views">{switcher}</span>]}
      />
      <DriverPapers />
    </div>
  );
}

function PaperPhoto({ id, name }: { id: string; name: string }) {
  const { t } = useI18n();
  const [file, setFile] = useState<{ url: string; image: boolean } | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let closed = false;
    let url: string | null = null;
    setFailed(false);
    setFile(null);
    fetchDriverPaperFile(id).then(
      (blob) => {
        if (closed) return;
        url = URL.createObjectURL(blob);
        setFile({ url, image: blob.type.startsWith('image/') });
      },
      () => {
        if (!closed) setFailed(true);
      },
    );
    return () => {
      closed = true;
      if (url) URL.revokeObjectURL(url);
    };
  }, [id, attempt]);

  if (failed) {
    return (
      <StateView
        kind="error"
        title={t(`${TEXT}.fileFailed`)}
        onRetry={() => setAttempt((value) => value + 1)}
      />
    );
  }
  if (!file) return <StateView kind="loading" />;
  return (
    <figure style={{ margin: 0 }}>
      {file.image ? (
        <img
          src={file.url}
          alt={name}
          style={{ display: 'block', maxInlineSize: '100%', maxBlockSize: '50vh', marginInline: 'auto' }}
          onError={() => setFailed(true)}
        />
      ) : null}
      <figcaption style={{ marginBlockStart: 8 }}>
        <a className="btn btn--sm btn--ghost" href={file.url} target="_blank" rel="noreferrer">
          {t(`${TEXT}.openTab`)}
        </a>
      </figcaption>
    </figure>
  );
}

function PaperDrawer({ row, onClose }: { row: Row; onClose: () => void }) {
  const { t, timeZone, fmtDateTime } = useI18n();
  const id = useId();
  const canWrite = useCapability(CAP.FLEET_WRITE);
  const review = useReviewDriverPaper();
  const [refusing, setRefusing] = useState(false);
  const [reason, setReason] = useState('');
  const [expiresOn, setExpiresOn] = useState('');
  const [error, setError] = useState<string | null>(null);
  const answerable = row.state === 'pending' && canWrite && !row.is_own;

  async function send(decision: 'approve' | 'refuse') {
    setError(null);
    try {
      await review.mutateAsync({
        id: row.id,
        decision,
        reason: decision === 'refuse' ? reason.trim() : undefined,
        expiresOn: decision === 'approve' ? expiresOn || undefined : undefined,
      });
      pushToast(t(`${TEXT}.done.${decision}`), 'good');
      onClose();
    } catch (failure) {
      setError(t(refusalKey(failure, `${TEXT}.errors`, REFUSALS, 'failed')));
    }
  }

  function ask(next: boolean) {
    setRefusing(next);
    setReason('');
    setError(null);
  }

  const footer = !answerable ? undefined : refusing ? (
    <>
      <Button label={t('driverRequests.cancel')} kind="ghost" onClick={() => ask(false)} />
      <Button
        label={t(`${TEXT}.refuseAction`)}
        kind="danger"
        disabled={!reason.trim() || review.isPending}
        onClick={() => void send('refuse')}
      />
    </>
  ) : (
    <>
      <Button
        label={t(`${TEXT}.refuse`)}
        kind="ghost"
        disabled={review.isPending}
        onClick={() => ask(true)}
      />
      <Button
        label={t(`${TEXT}.approve`)}
        kind="primary"
        disabled={review.isPending}
        onClick={() => void send('approve')}
      />
    </>
  );

  const details: Array<[string, string, string | null | undefined]> = [
    ['driver', t('driverRequests.driver'), row.driver],
    ['plate', t(`${TEXT}.plate`), row.vehicle?.plate],
    ['vin', t(`${TEXT}.vin`), row.vehicle?.vin],
    ['model', t(`${TEXT}.model`), [row.vehicle?.model, row.vehicle?.year].filter(Boolean).join(' · ')],
    ['sent', t(`${TEXT}.sent`), fmtDateTime(row.submitted_at)],
    ['reviewed', t(`${TEXT}.reviewed`), row.reviewed_at ? fmtDateTime(row.reviewed_at) : null],
    ['reviewer', t(`${TEXT}.reviewedBy`), row.reviewed_by_name],
    [
      'expires',
      t(`${TEXT}.expires`),
      row.expires_on
        ? fmtDateTime(calendarDateInstant(row.expires_on), {
            year: 'numeric',
            month: 'short',
            day: 'numeric',
          })
        : null,
    ],
    ['reason', t('driverRequests.reason'), row.reason],
  ];

  return (
    <Drawer
      open
      size="lg"
      title={
        <span className="drawer-title">
          <span>{row.paper}</span>
          <Chip label={row.state_label} kind={TONE[row.state]} size="xs" />
          <small>
            <bdi>{row.driver}</bdi>
          </small>
        </span>
      }
      onClose={onClose}
      footer={footer}
    >
      <KvGrid
        rows={details
          .filter(([, , value]) => value)
          .map(([key, label, value]) => ({ key, label, value, editable: false }))}
      />
      {canWrite ? (
        <section aria-label={t(`${TEXT}.file`)} style={{ marginBlock: 14 }}>
          <PaperPhoto id={row.id} name={`${row.paper}, ${row.driver}`} />
        </section>
      ) : null}
      {row.state === 'pending' && row.is_own ? <p className="state__hint">{t(`${TEXT}.own`)}</p> : null}
      {answerable && refusing ? (
        <div className="field">
          <label htmlFor={`${id}-reason`} className="field__label">
            {t('driverRequests.reasonForDriver')}
          </label>
          <textarea
            id={`${id}-reason`}
            rows={3}
            maxLength={500}
            value={reason}
            onChange={(event) => setReason(event.target.value)}
          />
        </div>
      ) : null}
      {answerable && !refusing && row.kind === 'vehicle' ? (
        <p className="state__hint">{t(`${TEXT}.vehicleHint`)}</p>
      ) : null}
      {answerable && !refusing && row.kind === 'document' ? (
        <div className="field">
          <label htmlFor={`${id}-expires`} className="field__label">
            {t(`${TEXT}.expiryLabel`)}
          </label>
          <input
            id={`${id}-expires`}
            type="date"
            min={dateInputValueInZone(new Date(), timeZone)}
            value={expiresOn}
            onChange={(event) => setExpiresOn(event.target.value)}
          />
        </div>
      ) : null}
      {error ? (
        <p role="alert" style={{ color: 'var(--danger-ink)' }}>
          {error}
        </p>
      ) : null}
    </Drawer>
  );
}
