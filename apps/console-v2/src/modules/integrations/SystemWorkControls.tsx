import { useRef, useState, type ReactNode } from 'react';
import { Button } from '@/components/Button';
import { Modal } from '@/components/Modal';
import { newActionIdempotencyKey, useRunSystemWorkAction } from '@/lib/background-work-queries';
import {
  QUEUE_STATUSES,
  type BackgroundWork,
  type NeighborPolicy,
  type QueueFilter,
} from '@/lib/data-source/background-work';
import { catalogLabel } from '@/lib/decision-labels';
import { useT } from '@/lib/i18n';
import { useCompleteResourceList } from '@/lib/queries';
import type { OrganizationRow } from '@/shell/TenantPicker';

const row = { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 'var(--s-3)' } as const;

function Choice(props: {
  label: string;
  value?: string;
  change: (value: string) => void;
  children: ReactNode;
}) {
  const { label, value, change, children } = props;
  return (
    <label className="field" style={{ minWidth: 0, flex: '1 1 12rem' }}>
      <span className="field__label">{label}</span>
      <select value={value ?? ''} onChange={(e) => change(e.target.value)}>
        {children}
      </select>
    </label>
  );
}

export function SystemWorkControls(props: {
  filter: QueueFilter;
  change: (next: QueueFilter) => void;
  canChooseTenant: boolean;
  canEdit: boolean;
  queueKeys: string[];
  data?: BackgroundWork;
}) {
  const { filter, change, canChooseTenant, canEdit, queueKeys, data } = props;
  const t = useT();
  const [editing, setEditing] = useState(false);
  const orgs = useCompleteResourceList<OrganizationRow>(
    'organizations',
    { sort: { key: 'name', dir: 'asc' } },
    { enabled: canChooseTenant },
  );
  const tenants = (scope?: string) =>
    canChooseTenant
      ? orgs.data?.rows
          .filter((org) => !scope || org.id === scope)
          .map((org) => (
            <option key={org.id} value={org.id} dir="auto">
              {org.name}
            </option>
          ))
      : null;
  const queues = queueKeys.map((key) => (
    <option key={key} value={key}>
      {catalogLabel(t, 'backgroundWork.queue', key) ?? key}
    </option>
  ));
  const all = <option value="">{t('common.all')}</option>;
  const title = t('backgroundWork.system.limits');
  return (
    <div style={row}>
      {canChooseTenant && (
        <Choice
          label={t('backgroundWork.col.organization')}
          value={filter.organization_id}
          change={(id) => change({ ...filter, organization_id: id || undefined })}
        >
          {all}
          {tenants()}
        </Choice>
      )}
      {canChooseTenant && orgs.isError && (
        <Button label={t('common.retry')} onClick={() => void orgs.refetch()} />
      )}
      <Choice
        label={t('backgroundWork.col.queue')}
        value={filter.queue_key}
        change={(key) => change({ ...filter, queue_key: key || undefined })}
      >
        {all}
        {queues}
      </Choice>
      <Choice
        label={t('backgroundWork.col.status')}
        value={filter.status}
        change={(value) => change({ ...filter, status: QUEUE_STATUSES.find((status) => status === value) })}
      >
        {all}
        {QUEUE_STATUSES.map((status) => (
          <option key={status} value={status}>
            {t(`backgroundWork.status.${status}`)}
          </option>
        ))}
      </Choice>
      {canEdit && data?.policies && (
        <>
          <Button
            label={title}
            onClick={() => setEditing(true)}
            disabled={
              !!filter.organization_id && !orgs.data?.rows.some((org) => org.id === filter.organization_id)
            }
          />
          {editing && (
            <PolicyEditor
              key={String(canChooseTenant)}
              {...{ title, queues, filter }}
              tenants={tenants(filter.organization_id)}
              policies={data.policies}
              close={() => setEditing(false)}
            />
          )}
        </>
      )}
    </div>
  );
}

function PolicyEditor(props: {
  title: string;
  tenants: ReactNode;
  queues: ReactNode;
  filter: QueueFilter;
  policies: NeighborPolicy[];
  close: () => void;
}) {
  const { title, tenants, queues, filter, policies, close } = props;
  const t = useT();
  const [tenant, setTenant] = useState(filter.organization_id ?? '');
  const [queue, setQueue] = useState(filter.queue_key ?? '');
  const scope = tenant ? 'tenant' : 'system';
  const policy = policies.find(
    (p) => p.scope_type === scope && (p.scope_id ?? '') === tenant && p.queue_key === queue,
  );
  const action = useRunSystemWorkAction(close);
  const intent = useRef('');
  return (
    <Modal
      open
      title={title}
      onClose={() => {
        if (!action.isPending) close();
      }}
    >
      <form
        onChange={() => {
          intent.current = '';
        }}
        onSubmit={(event) => {
          event.preventDefault();
          const fields = new FormData(event.currentTarget);
          const reason = String(fields.get('reason') ?? '').trim();
          if (!queue || !reason || action.isPending) return;
          intent.current ||= newActionIdempotencyKey('policy_upsert', queue);
          action.mutate({
            action: 'policy_upsert',
            args: {
              scope_type: scope,
              scope_id: tenant || null,
              queue_key: queue,
              max_inflight: Number(fields.get('max_inflight')),
              max_per_minute: Number(fields.get('max_per_minute')),
              enabled: fields.has('enabled'),
              reason,
              idempotency_key: intent.current,
            },
          });
        }}
      >
        <fieldset disabled={action.isPending} style={{ border: 0, padding: 0, minWidth: 0 }}>
          <Choice label={t('backgroundWork.system.scope')} value={tenant} change={setTenant}>
            <option value="">{t('backgroundWork.system.system')}</option>
            {tenants}
          </Choice>
          <Choice label={t('backgroundWork.col.queue')} value={queue} change={setQueue}>
            <option value="">{t('backgroundWork.system.chooseQueue')}</option>
            {queues}
          </Choice>
          {queue && (
            <div key={JSON.stringify([tenant, queue])}>
              <div style={row}>
                {(['max_inflight', 'max_per_minute'] as const).map((name) => (
                  <label key={name} className="field" style={{ minWidth: 0, flex: 1 }}>
                    <span className="field__label">{t(`backgroundWork.system.${name}`)}</span>
                    <input
                      name={name}
                      type="number"
                      min={1}
                      max={2147483647}
                      required
                      defaultValue={policy?.[name]}
                    />
                  </label>
                ))}
              </div>
              <label>
                <input type="checkbox" name="enabled" defaultChecked={policy?.enabled ?? true} />{' '}
                {t('backgroundWork.system.enabled')}
              </label>
              <label className="field">
                <span className="field__label">{t('backgroundWork.system.reasonPrompt')}</span>
                <input name="reason" required pattern=".*\S.*" dir="auto" />
              </label>
            </div>
          )}
        </fieldset>
        <div style={{ ...row, justifyContent: 'flex-end' }}>
          <Button label={t('common.cancel')} disabled={action.isPending} onClick={close} />
          <Button
            type="submit"
            kind="primary"
            label={t(action.isPending ? 'common.loading' : 'common.save')}
            disabled={!queue || action.isPending}
          />
        </div>
      </form>
    </Modal>
  );
}
