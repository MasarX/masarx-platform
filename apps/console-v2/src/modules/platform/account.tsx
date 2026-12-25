// account.tsx: an organization downloads its data, sees who from support opened it, and can close its account.
import { useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Button } from '@/components/Button';
import { PageHeader } from '@/components/PageHeader';
import { StateView } from '@/components/StateView';
import { pushToast } from '@/components/toastStore';
import { useModal } from '@/hooks/useOverlay';
import { CAP } from '@/lib/capabilities';
import type { TenantAccount } from '@/lib/data-source/tenants';
import { fill, fillNodes, useI18n } from '@/lib/i18n';
import { useCapability, useIdentity } from '@/lib/identity';
import { useTenantAccount, useTenantLifecycleChange } from '@/lib/tenant-queries';
import { ExportCancelled, readDataset, rowsToCsv, saveFile, type ExportRow } from './account-export';
import { ReasonForm, SessionList, TenantStatusChip } from './tenant-parts';

interface Progress {
  dataset: string;
  done: number;
  total: number;
}

function ExportSection({ account, canManage }: { account: TenantAccount; canManage: boolean }) {
  const { t, tCount, fmtNumber, fmtDateTime } = useI18n();
  const client = useQueryClient();
  const [progress, setProgress] = useState<Progress | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const running = useRef<AbortController | null>(null);
  useEffect(
    () => () => {
      const controller = running.current;
      running.current = null;
      controller?.abort();
    },
    [],
  );

  const name = (key: string) => t(`platformAccount.datasets.${key}`, key);
  const fileBase = `${account.tenant.name.replace(/[^\p{L}\p{N}]+/gu, '-')}-${new Date().toISOString().slice(0, 10)}`;

  const run = async (
    datasets: TenantAccount['datasets'],
    save: (data: Record<string, ExportRow[]>) => void,
  ) => {
    const controller = new AbortController();
    running.current = controller;
    setFailed(null);
    const data: Record<string, ExportRow[]> = {};
    let current = '';
    try {
      for (const { key, rows: total } of datasets) {
        current = key;
        setProgress({ dataset: key, done: 0, total });
        data[key] = await readDataset(key, controller.signal, (done) =>
          // Rows can be added while the file is prepared.
          setProgress({ dataset: key, done, total: Math.max(done, total) }),
        );
      }
      save(data);
      pushToast(t('platformAccount.export.done'), 'good');
      void client.invalidateQueries({ queryKey: ['tenant_admin', 'account'] });
    } catch (error) {
      if (error instanceof ExportCancelled) {
        // Leaving the page also cancels; only a person who is still here needs to be told.
        if (running.current === controller) pushToast(t('platformAccount.export.cancelled'), 'info');
      } else {
        setFailed(current);
      }
    } finally {
      if (running.current === controller) {
        running.current = null;
        setProgress(null);
      }
    }
  };

  return (
    <section className="card" aria-labelledby="account-export">
      <div className="tenant-card__head">
        <h2 className="tenant-card__title" id="account-export">
          {t('platformAccount.export.title')}
        </h2>
        {canManage ? (
          <Button
            label={t('platformAccount.export.downloadAll')}
            iconName="download"
            kind="primary"
            disabled={progress !== null}
            onClick={() =>
              void run(account.datasets, (data) =>
                saveFile(
                  `${fileBase}.json`,
                  JSON.stringify(
                    { exported_at: new Date().toISOString(), organization: account.tenant.name, data },
                    null,
                    2,
                  ),
                  'application/json',
                ),
              )
            }
          />
        ) : null}
      </div>
      <div>
        {canManage ? null : <p className="tenant-note">{t('platformAccount.export.needsManage')}</p>}
        <div role="status">
          {progress ? (
            <div className="tenant-actions">
              <span>
                {fill(t('platformAccount.export.progress'), {
                  name: name(progress.dataset),
                  done: fmtNumber(progress.done),
                  total: fmtNumber(progress.total),
                })}
              </span>
              <Button
                label={t('platformAccount.export.cancel')}
                size="sm"
                onClick={() => running.current?.abort()}
              />
            </div>
          ) : null}
        </div>
        {failed ? (
          <p role="alert" className="tenant-error">
            {fill(t('platformAccount.export.failed'), { name: name(failed) })}
          </p>
        ) : null}
        <ul className="tenant-list">
          {account.datasets.map((dataset) => (
            <li key={dataset.key}>
              <div className="tenant-list__text">
                <span>{name(dataset.key)}</span>
                <span className="tenant-note">{tCount('platformAccount.export.rows', dataset.rows)}</span>
              </div>
              {canManage ? (
                <Button
                  label={t('platformAccount.export.downloadCsv')}
                  ariaLabel={fill(t('platformAccount.export.downloadCsvFor'), { name: name(dataset.key) })}
                  size="sm"
                  disabled={progress !== null || dataset.rows === 0}
                  onClick={() =>
                    void run([dataset], (data) =>
                      saveFile(
                        `${fileBase}-${dataset.key}.csv`,
                        rowsToCsv(data[dataset.key] ?? []),
                        'text/csv',
                      ),
                    )
                  }
                />
              ) : null}
            </li>
          ))}
        </ul>
        {account.last_export_at ? (
          <p className="tenant-note">
            {fillNodes(t('platformAccount.export.last'), {
              when: <bdi key="when">{fmtDateTime(account.last_export_at)}</bdi>,
            })}
          </p>
        ) : null}
      </div>
    </section>
  );
}

function CloseSection({ account, canManage }: { account: TenantAccount; canManage: boolean }) {
  const { t, tCount, fmtDateTime } = useI18n();
  const modal = useModal();
  const change = useTenantLifecycleChange();
  const { tenant } = account;
  const closing = tenant.lifecycle_status === 'closing';
  const action = closing ? 'cancel_closure' : 'schedule_closure';
  const label = t(closing ? 'platformAccount.close.keep' : 'platformAccount.close.action');
  const notice = tCount('platformAccount.close.hint', account.closure_notice_days);

  const open = () =>
    modal.open({
      title: label,
      body: (
        <ReasonForm
          action={action}
          explain={closing ? t('platformAccount.close.keepHint') : notice}
          submitLabel={label}
          confirmName={closing ? undefined : tenant.name}
          onCancel={() => modal.close()}
          onSubmit={async (reason, confirmName) => {
            await change.mutateAsync({
              organization_id: tenant.id,
              action,
              reason,
              ...(confirmName === undefined ? {} : { confirm_name: confirmName }),
            });
            pushToast(t(closing ? 'platformAccount.close.kept' : 'platformAccount.close.scheduled'), 'good');
            modal.close();
          }}
        />
      ),
    });

  return (
    <section className="card" aria-labelledby="account-close">
      <div className="tenant-card__head">
        <h2 className="tenant-card__title" id="account-close">
          {t('platformAccount.close.title')}
        </h2>
        {canManage ? <Button label={label} kind={closing ? undefined : 'danger'} onClick={open} /> : null}
      </div>
      <div>
        {closing && tenant.closure_scheduled_for ? (
          <strong>
            {fillNodes(t('platformAccount.close.closing'), {
              date: (
                <bdi key="date">
                  {fmtDateTime(tenant.closure_scheduled_for, {
                    day: 'numeric',
                    month: 'long',
                    year: 'numeric',
                  })}
                </bdi>
              ),
            })}
          </strong>
        ) : (
          <p>{notice}</p>
        )}
      </div>
      {modal.node}
    </section>
  );
}

export function AccountModule() {
  const { t } = useI18n();
  const { isTenantUser, currentTenantId, supportSession } = useIdentity();
  const canRead = useCapability(CAP.ORGANIZATIONS_READ);
  const canWrite = useCapability(CAP.ORGANIZATIONS_WRITE);
  const allowed = canRead && isTenantUser();
  const query = useTenantAccount(supportSession?.organization_id ?? currentTenantId(), allowed);
  const account = query.data;
  const canManage = canWrite && account?.can_manage === true;

  return (
    <div className="page" data-testid="account-page">
      <PageHeader
        eyebrow={t('platformAccount.eyebrow')}
        titleAccent={t('platformAccount.title')}
        titlePlain=""
        pills={
          account ? [<TenantStatusChip key="status" status={account.tenant.lifecycle_status} />] : undefined
        }
      />
      {!allowed ? (
        <StateView
          kind="denied"
          capability={canRead ? undefined : CAP.ORGANIZATIONS_READ}
          hint={t('platformAccount.tenantOnly')}
        />
      ) : query.isLoading ? (
        <StateView kind="loading" />
      ) : query.isError || !account ? (
        <StateView
          kind="error"
          title={t('platformAccount.loadFailed')}
          onRetry={() => void query.refetch()}
        />
      ) : (
        <div className="tenant-sections">
          <ExportSection account={account} canManage={canManage} />
          <section className="card" aria-labelledby="account-support">
            <div className="tenant-card__head">
              <h2 className="tenant-card__title" id="account-support">
                {t('platformAccount.support.title')}
              </h2>
            </div>
            <div>
              <SessionList sessions={account.sessions} emptyText={t('platformAccount.support.none')} />
            </div>
          </section>
          <CloseSection account={account} canManage={canManage} />
        </div>
      )}
    </div>
  );
}
