import { useState, type FormEvent } from 'react';
import { formatDateTimeRange } from '@masarx/ui/pickup-operations-utils';
import { Button } from '@/components/Button';
import { Chip, type ChipKind } from '@/components/Chip';
import { Modal } from '@/components/Modal';
import { OrganizationTimeNote } from '@/components/OrganizationTimeNote';
import { PageHeader } from '@/components/PageHeader';
import { StateView } from '@/components/StateView';
import { isPublicComponent } from '@/lib/component-health';
import { zonedDateTimeInputToUtc } from '@/lib/date-input';
import { resolveIntlLocale, useI18n } from '@/lib/i18n';
import { useComponentHealthMutation, useComponentHealthRegistry, type HealthUpdate } from '@/lib/queries';
import type {
  ComponentHealthIncidentRow,
  ComponentHealthMaintenanceRow,
  ComponentHealthRow,
  ComponentHealthStatus,
} from '@/lib/data-source';

const tone: Record<ComponentHealthStatus, ChipKind> = {
  unknown: 'neutral',
  operational: 'good',
  degraded: 'warn',
  down: 'danger',
};
const actions = {
  component: 'edit',
  observation: 'publish',
  incident: 'addIncident',
  maintenance: 'addMaintenance',
};
type Selection = { action: keyof typeof actions; id: string } | { action: 'create' };
type Registry = ReturnType<typeof useComponentHealthRegistry>;
type HealthEvent = ComponentHealthIncidentRow | ComponentHealthMaintenanceRow;

export function ComponentHealthModule() {
  const { t } = useI18n();
  const registry = useComponentHealthRegistry();
  if (!registry.access.read) return <StateView kind="empty" title={t('componentHealth.accessDenied')} />;
  if (registry.isPending) return <StateView kind="loading" title={t('common.loading')} />;
  if (registry.isError) return <StateView kind="error" title={t('componentHealth.loadError')} />;

  return <Workspace key={registry.access.key} registry={registry} />;
}

function Workspace({ registry }: { registry: Registry }) {
  const { t, locale, fmtDateTime, displayTimeZone } = useI18n();
  const { access } = registry;
  const mutation = useComponentHealthMutation(access);
  const [selection, setSelection] = useState<Selection>();
  const { components, incidents, maintenance } = registry.data!;
  const selected =
    selection && 'id' in selection ? components.find((row) => row.id === selection.id) : undefined;
  const events = new Map<string, HealthEvent[]>();
  for (const item of [...incidents, ...maintenance]) {
    const group = events.get(item.component_id) ?? [];
    group.push(item);
    events.set(item.component_id, group);
  }
  const editable = (row: ComponentHealthRow) =>
    access.write && (access.platform || row.organization_id === access.tenant);
  const name = (row: ComponentHealthRow) => (locale === 'ar' ? row.name_ar : row.name_en);
  const open = (next: Selection) => {
    mutation.reset();
    setSelection(next);
  };
  const closeEvent = (item: HealthEvent) => {
    const { id, component_id, title_en, title_ar, summary_en, summary_ar } = item;
    if (!id || summary_en === undefined || summary_ar === undefined) return;
    const payload = { id, component_id, title_en, title_ar, summary_en, summary_ar };
    if ('starts_at' in item) {
      mutation.mutate({
        action: 'maintenance',
        payload: {
          ...payload,
          starts_at: item.starts_at,
          ends_at: item.ends_at,
          status: 'cancelled',
        },
      });
    } else {
      mutation.mutate({ action: 'incident', payload: { ...payload, status: 'resolved' } });
    }
  };

  return (
    <div className="page" data-testid="component-health-page">
      <PageHeader
        titlePlain={t('componentHealth.title')}
        actions={[
          <Button
            key="refresh"
            label={t('componentHealth.refresh')}
            iconName="refresh"
            kind="ghost"
            disabled={registry.isFetching || mutation.isPending}
            onClick={() => void registry.refetch()}
          />,
          ...(access.write
            ? [
                <Button
                  key="create"
                  kind="primary"
                  label={t('componentHealth.create')}
                  disabled={mutation.isPending}
                  onClick={() => open({ action: 'create' })}
                />,
              ]
            : []),
        ]}
      />
      {mutation.isSuccess && <span role="status">{t('componentHealth.saveSuccess')}</span>}
      {!selection && mutation.isError && <span role="alert">{t('componentHealth.saveError')}</span>}
      <section className="card grid gap-4" aria-label={t('componentHealth.title')}>
        {!components.length && <StateView kind="empty" title={t('componentHealth.noComponents')} />}
        {components.map((row) => (
          <article
            key={row.id}
            className="min-w-0 grid gap-2"
            aria-label={name(row)}
            data-testid={`component-health-row-${row.component_key}`}
          >
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="break-words min-w-0">
                <bdi>{name(row)}</bdi>
              </h2>
              <small className="break-all">
                <bdi>{row.component_key}</bdi>
              </small>
              <Chip
                label={t(`componentHealth.statuses.${row.status ?? 'unknown'}`)}
                kind={tone[row.status ?? 'unknown']}
                size="xs"
              />
              <Chip
                label={t(
                  isPublicComponent(row) ? 'componentHealth.publicLabel' : 'componentHealth.privateLabel',
                )}
                size="xs"
              />
              {row.organization_id && <Chip label={t('componentHealth.tenant')} size="xs" />}
              {editable(row) && (
                <div className="ms-auto flex flex-wrap gap-1">
                  {(Object.keys(actions) as (keyof typeof actions)[]).map((action) => (
                    <Button
                      key={action}
                      kind="ghost"
                      size="sm"
                      disabled={mutation.isPending}
                      label={t(`componentHealth.${actions[action]}`)}
                      onClick={() => open({ action, id: row.id })}
                    />
                  ))}
                </div>
              )}
            </div>
            {events.get(row.id)?.map((item, index) => {
              const window = 'starts_at' in item;
              return (
                <div key={item.id ?? index} className="flex flex-wrap items-center gap-2 text-sm">
                  <Chip
                    label={t(window ? 'componentHealth.maintenance' : 'componentHealth.incident')}
                    size="xs"
                  />
                  <bdi className="break-words min-w-0">{locale === 'ar' ? item.title_ar : item.title_en}</bdi>
                  <bdi>
                    {window
                      ? formatDateTimeRange(
                          item.starts_at,
                          item.ends_at,
                          resolveIntlLocale(locale),
                          displayTimeZone,
                        )
                      : fmtDateTime(item.started_at)}
                  </bdi>
                  <Chip label={t(`componentHealth.${item.status}`)} size="xs" />
                  {editable(row) && (item.status === 'active' || item.status === 'scheduled') && (
                    <Button
                      kind="ghost"
                      size="sm"
                      disabled={
                        mutation.isPending || !item.id || item.summary_en == null || item.summary_ar == null
                      }
                      onClick={() => closeEvent(item)}
                      label={t(window ? 'componentHealth.cancelMaintenance' : 'componentHealth.resolve')}
                    />
                  )}
                </div>
              );
            })}
          </article>
        ))}
      </section>
      {selection && access.write && (selection.action === 'create' || (selected && editable(selected))) && (
        <Editor
          action={selection.action}
          row={selected}
          registry={registry}
          mutation={mutation}
          close={() => setSelection(undefined)}
        />
      )}
    </div>
  );
}

function Editor({
  action,
  row,
  registry,
  mutation,
  close,
}: {
  action: Selection['action'];
  row?: ComponentHealthRow;
  registry: Registry;
  mutation: ReturnType<typeof useComponentHealthMutation>;
  close: () => void;
}) {
  const { t, timeZone, locale } = useI18n();
  const [error, setError] = useState('');
  const component = action === 'component' || action === 'create';
  const org = row ? row.organization_id : registry.access.platform ? null : registry.access.tenant;
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (mutation.isPending) return;
    const form = new FormData(event.currentTarget);
    const text = (key: string) => String(form.get(key) ?? '').trim();
    const save = (change: HealthUpdate) => mutation.mutate(change, { onSuccess: close });
    const title_en = text('en');
    const title_ar = text('ar');
    if (action !== 'observation' && (!title_en || !title_ar)) return setError('required');
    if (component) {
      const component_key = row?.component_key ?? text('key');
      if (!/^[a-z0-9][a-z0-9._-]{1,63}$/.test(component_key)) return setError('invalidKey');
      if (
        !row &&
        registry.data?.components.some((c) => c.organization_id === org && c.component_key === component_key)
      )
        return setError('duplicate');
      save({
        action: 'component',
        payload: {
          component_key,
          organization_id: org,
          name_en: title_en,
          name_ar: title_ar,
          is_public: org === null && form.has('public'),
          description_en: row?.description_en ?? '',
          description_ar: row?.description_ar ?? '',
          sort_order: row?.sort_order ?? 0,
        },
      });
    } else if (row) {
      const component_id = row.id;
      const title = { component_id, title_en, title_ar };
      if (action === 'observation') {
        const status = text('status') as ComponentHealthStatus;
        if (Object.hasOwn(tone, status)) save({ action, payload: { component_id, status } });
      } else if (action === 'incident') {
        save({ action, payload: { ...title, status: 'active' } });
      } else {
        const starts_at = zonedDateTimeInputToUtc(text('start'), timeZone);
        const ends_at = zonedDateTimeInputToUtc(text('end'), timeZone);
        if (!starts_at || !ends_at || starts_at >= ends_at || Date.parse(starts_at) <= Date.now())
          return setError('invalidWindow');
        save({ action, payload: { ...title, starts_at, ends_at, status: 'scheduled' } });
      }
    }
  };
  const invalid = (field: string) => ({
    'aria-invalid': error === field,
    'aria-describedby': error === field ? 'health-validation' : undefined,
  });
  return (
    <Modal
      open
      title={t(`componentHealth.${action === 'create' ? action : actions[action]}`)}
      onClose={() => {
        if (!mutation.isPending) {
          mutation.reset();
          close();
        }
      }}
    >
      <form onSubmit={submit} noValidate onChange={() => setError('')}>
        <fieldset disabled={mutation.isPending}>
          {row && (
            <legend className="mb-3 break-words">
              <bdi>{locale === 'ar' ? row.name_ar : row.name_en}</bdi>
            </legend>
          )}
          {component && (
            <label className="field">
              {t('componentHealth.key')}
              <input
                name="key"
                required
                readOnly={!!row}
                defaultValue={row?.component_key}
                {...invalid(error === 'duplicate' ? 'duplicate' : 'invalidKey')}
              />
            </label>
          )}
          {action === 'observation' ? (
            <label className="field">
              {t('componentHealth.status')}
              <select name="status" defaultValue={row?.status ?? 'unknown'}>
                {Object.keys(tone).map((value) => (
                  <option key={value} value={value}>
                    {t(`componentHealth.statuses.${value}`)}
                  </option>
                ))}
              </select>
            </label>
          ) : (
            <>
              <label className="field">
                {t('componentHealth.titleLabel')}
                <input
                  required
                  name="en"
                  lang="en"
                  dir="auto"
                  defaultValue={component ? row?.name_en : ''}
                  {...invalid('required')}
                />
              </label>
              <label className="field">
                {t('componentHealth.titleArabicLabel')}
                <input
                  required
                  name="ar"
                  lang="ar"
                  dir="rtl"
                  defaultValue={component ? row?.name_ar : ''}
                  {...invalid('required')}
                />
              </label>
            </>
          )}
          {component && org === null && (
            <label className="flex items-center gap-2">
              <input type="checkbox" name="public" defaultChecked={row?.is_public ?? false} />
              {t('componentHealth.visibility')}
            </label>
          )}
          {action === 'maintenance' && (
            <>
              <label className="field">
                {t('componentHealth.start')}
                <input name="start" type="datetime-local" required {...invalid('invalidWindow')} />
              </label>
              <label className="field">
                {t('componentHealth.end')}
                <input name="end" type="datetime-local" required {...invalid('invalidWindow')} />
              </label>
              <OrganizationTimeNote />
            </>
          )}
        </fieldset>
        {error ? (
          <p id="health-validation" role="alert">
            {t(`componentHealth.${error}`)}
          </p>
        ) : (
          mutation.isError && <p role="alert">{t('componentHealth.saveError')}</p>
        )}
        <div className="mt-4 flex justify-end gap-2">
          <Button
            kind="ghost"
            label={t('common.cancel')}
            disabled={mutation.isPending}
            onClick={() => {
              mutation.reset();
              close();
            }}
          />
          <Button
            kind="primary"
            type="submit"
            label={t('componentHealth.save')}
            disabled={mutation.isPending}
          />
        </div>
      </form>
    </Modal>
  );
}
