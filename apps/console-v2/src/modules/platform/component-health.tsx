import { useState } from 'react';
import { Button } from '@/components/Button';
import { Chip, type ChipKind } from '@/components/Chip';
import { PageHeader } from '@/components/PageHeader';
import { StateView } from '@/components/StateView';
import { CAP } from '@/lib/capabilities';
import { useCapability, useIdentity } from '@/lib/identity';
import { useI18n } from '@/lib/i18n';
import { useComponentHealthMutation, useComponentHealthRegistry } from '@/lib/queries';
import type { ComponentHealthStatus } from '@/lib/data-source';

const STATUSES: ComponentHealthStatus[] = ['unknown', 'operational', 'degraded', 'down'];
const tone: Record<ComponentHealthStatus, ChipKind> = {
  unknown: 'neutral',
  operational: 'good',
  degraded: 'warn',
  down: 'danger',
};

export function ComponentHealthModule() {
  const { t } = useI18n();
  const identity = useIdentity();
  const read = useCapability(CAP.OBSERVABILITY_READ);
  const write = useCapability(CAP.SYSTEM_WRITE);
  const registry = useComponentHealthRegistry();
  const mutation = useComponentHealthMutation();
  const [selected, setSelected] = useState<string>('');
  const [status, setStatus] = useState<ComponentHealthStatus>('operational');
  const [action, setAction] = useState<'observation' | 'incident' | 'maintenance'>('observation');
  const [title, setTitle] = useState('');
  const [titleArabic, setTitleArabic] = useState('');
  const components = registry.data?.components ?? [];

  if (!read && !identity.isPlatformUser())
    return <StateView kind="empty" title={t('componentHealth.accessDenied')} />;
  if (registry.isPending) return <StateView kind="loading" title={t('common.loading')} />;
  if (registry.isError)
    return (
      <StateView
        kind="error"
        title={registry.error instanceof Error ? registry.error.message : t('common.loadFailed')}
      />
    );

  const publish = () => {
    if (!selected || !write) return;
    if (action === 'observation') mutation.mutate({ action, payload: { component_id: selected, status } });
    else if (action === 'incident')
      mutation.mutate({
        action,
        payload: { component_id: selected, title_en: title, title_ar: titleArabic, status: 'active' },
      });
    else
      mutation.mutate({
        action,
        payload: {
          component_id: selected,
          title_en: title,
          title_ar: titleArabic,
          starts_at: new Date().toISOString(),
          ends_at: new Date(Date.now() + 3600000).toISOString(),
          status: 'scheduled',
        },
      });
  };

  return (
    <div className="page" data-testid="component-health-page">
      <PageHeader
        eyebrow={t('componentHealth.eyebrow')}
        titlePlain={t('componentHealth.title')}
        titleAccent=""
        actions={[
          <Button
            key="refresh"
            label={t('componentHealth.refresh')}
            iconName="refresh"
            kind="ghost"
            onClick={() => void registry.refetch()}
          />,
        ]}
      />
      <p className="page-subtitle">{t('componentHealth.subtitle')}</p>
      <section className="card" aria-label={t('componentHealth.title')}>
        {components.length === 0 ? (
          <StateView kind="empty" title={t('componentHealth.noComponents')} />
        ) : (
          <div className="dt--rows">
            {components.map((component) => (
              <div
                className="dt__prow"
                key={component.id}
                data-testid={`component-health-row-${component.component_key}`}
              >
                <div>
                  <strong>
                    <bdi>{component.name_en}</bdi>
                  </strong>
                  <small>
                    <bdi>{component.component_key}</bdi>
                  </small>
                </div>
                <span className="flex items-center gap-2">
                  <Chip
                    label={t(`componentHealth.statuses.${component.status ?? 'unknown'}`)}
                    kind={tone[component.status ?? 'unknown']}
                    size="xs"
                  />
                  <Chip
                    label={
                      component.is_public
                        ? t('componentHealth.publicLabel')
                        : t('componentHealth.privateLabel')
                    }
                    kind={component.is_public ? 'good' : 'neutral'}
                    size="xs"
                  />
                </span>
                <Button
                  label={t('componentHealth.publish')}
                  kind="ghost"
                  size="sm"
                  disabled={!write}
                  onClick={() => {
                    setSelected(component.id);
                    setAction('observation');
                  }}
                />
                <Button
                  label={t('componentHealth.addIncident')}
                  kind="ghost"
                  size="sm"
                  disabled={!write}
                  onClick={() => {
                    setSelected(component.id);
                    setAction('incident');
                  }}
                />
                <Button
                  label={t('componentHealth.addMaintenance')}
                  kind="ghost"
                  size="sm"
                  disabled={!write}
                  onClick={() => {
                    setSelected(component.id);
                    setAction('maintenance');
                  }}
                />
              </div>
            ))}
          </div>
        )}
      </section>
      {selected ? (
        <section className="card" aria-label={t('componentHealth.publish')}>
          {action === 'observation' ? (
            <label>
              {t('componentHealth.status')}
              <select
                value={status}
                onChange={(event) => setStatus(event.target.value as ComponentHealthStatus)}
                disabled={!write}
              >
                {STATUSES.map((value) => (
                  <option key={value} value={value}>
                    {t(`componentHealth.statuses.${value}`)}
                  </option>
                ))}
              </select>
            </label>
          ) : (
            <>
              <label>
                {t('componentHealth.titleLabel')}
                <input value={title} onChange={(event) => setTitle(event.target.value)} disabled={!write} />
              </label>
              <label>
                {t('componentHealth.titleArabicLabel')}
                <input
                  lang="ar"
                  dir="rtl"
                  value={titleArabic}
                  onChange={(event) => setTitleArabic(event.target.value)}
                  disabled={!write}
                />
              </label>
            </>
          )}
          <Button
            label={t('componentHealth.save')}
            kind="primary"
            disabled={!write || mutation.isPending}
            onClick={publish}
          />
          {mutation.isSuccess ? <span role="status">{t('componentHealth.saveSuccess')}</span> : null}
          {mutation.isError ? <span role="alert">{t('componentHealth.saveError')}</span> : null}
        </section>
      ) : null}
    </div>
  );
}
