// Which workflow runs at each step of a business action, and whether this level runs its own copy.
import { useMemo, useState } from 'react';
import { Button } from '@/components/Button';
import { Chip } from '@/components/Chip';
import { DataTable, type DataTableAction, type DataTableColumn } from '@/components/DataTable';
import { Drawer } from '@/components/Drawer';
import { Modal } from '@/components/Modal';
import { StateView } from '@/components/StateView';
import { UseDefaultSetting } from '@/components/UseDefaultSetting';
import { pushToast } from '@/components/toastStore';
import { CAP } from '@/lib/capabilities';
import type { StageBindingChange, WorkflowStageBinding } from '@/lib/data-source/workflow-gaps';
import { fill, useI18n } from '@/lib/i18n';
import {
  isOwnStageBinding,
  useChangeWorkflowStageBinding,
  useWorkflowStageBindings,
} from '@/lib/workflow-gaps-queries';
import { ToolFacts } from '@/modules/platform/tool-tabs';
import { businessActionName, businessStageName, workflowName } from '../_shared/workflow-names';
import { useWorkflowScope } from './workflow-scope';
import { isWorkflowPermissionError } from '../_shared/permission-error';

interface VersionRow extends WorkflowStageBinding {
  id: string;
  when: string;
  event: string;
  workflow: string;
  state: string;
  set_by: string;
}

const LEVELS = ['global', 'tenant', 'client', 'sender'];
export const isOn = (row: WorkflowStageBinding) => row.stage_value?.enabled === true;

export function OwnVersions({ onOpenTemplate }: { onOpenTemplate: (templateId: string) => void }) {
  const { t, locale } = useI18n();
  const text = (key: string) => t(`workflowGaps.versions.${key}`);
  const scope = useWorkflowScope();
  const list = useWorkflowStageBindings(scope);
  const [openId, setOpenId] = useState<string | null>(null);
  const [change, setChange] = useState<{ kind: StageBindingChange; row: VersionRow } | null>(null);
  const locked = scope.scopeType === 'global';
  const level = scope.scopeType as 'tenant' | 'client' | 'sender';
  const hasOwnChoices =
    !locked &&
    Boolean(scope.scopeId) &&
    (list.data ?? []).some((row) => row.is_overridden_at_requested_scope);

  const rows = useMemo<VersionRow[]>(
    () =>
      (list.data ?? []).map((row) => {
        const event = businessActionName(row.binding_key, t, locale, row.binding_label);
        const level = String(row.resolved_scope_type ?? '');
        return {
          ...row,
          id: `${row.binding_key}/${row.stage_key}`,
          event,
          when: fill(t('workflowGaps.eventStage'), {
            event,
            stage: businessStageName(row.stage_key, t, locale, row.stage_label),
          }),
          workflow: row.workflow_template_id
            ? workflowName(row.workflow_template_name || row.workflow_template_id, t, locale)
            : t('workflowGaps.versions.noWorkflow'),
          state: t(`workflowGaps.${isOn(row) ? 'on' : 'off'}`),
          set_by: t(
            `workflowGaps.level.${isOwnStageBinding(row) ? 'own' : LEVELS.includes(level) ? level : 'other'}`,
          ),
        };
      }),
    [list.data, t, locale],
  );
  const selected = rows.find((row) => row.id === openId) ?? null;

  if (list.isPending) return <StateView kind="loading" />;
  if (list.isError) {
    return <StateView kind="error" title={text('loadFailed')} onRetry={() => void list.refetch()} />;
  }

  const columns: Array<DataTableColumn<VersionRow>> = [
    { key: 'when', label: text('when'), sortable: true, filterable: true, phone: 'name' },
    { key: 'workflow', label: text('workflow'), sortable: true, filterable: true, phone: 'detail' },
    {
      key: 'state',
      label: text('status'),
      sortable: true,
      filterable: true,
      phone: 'status',
      render: (raw, row) => <Chip label={String(raw)} kind={isOn(row) ? 'good' : 'neutral'} size="xs" />,
    },
    { key: 'set_by', label: text('setBy'), sortable: true, filterable: true },
    { key: 'event', label: text('event'), filterable: true, hidden: true },
  ];
  const actions: Array<DataTableAction<VersionRow>> = [
    {
      label: text('makeOwn'),
      icon: 'copy',
      capability: CAP.WORKFLOWS_WRITE,
      hidden: (row) => isOwnStageBinding(row),
      disabled: (row) => locked || !row.workflow_template_id,
      disabledReason: locked ? text('pickOrganization') : text('noWorkflow'),
      onClick: (row) => setChange({ kind: 'own', row }),
    },
    {
      label: text('useDefault'),
      icon: 'rotate',
      capability: CAP.WORKFLOWS_WRITE,
      hidden: (row) => !isOwnStageBinding(row),
      onClick: (row) => setChange({ kind: 'default', row }),
    },
  ];

  return (
    <section data-testid="workflow-own-versions">
      <p className="state__hint" style={{ margin: 0, padding: '10px 16px', maxWidth: '80ch' }}>
        {locked
          ? text('pickOrganization')
          : scope.name
            ? fill(text('about'), { name: scope.name })
            : text('aboutHere')}
      </p>
      {hasOwnChoices ? (
        <div style={{ padding: '0 16px 10px' }}>
          <UseDefaultSetting
            override={{ category: 'workflow_binding_policy', scopeType: level, scopeId: scope.scopeId! }}
            label={t('settingsOverrides.allWorkflows')}
            effect={t('settingsOverrides.workflows')}
            capability={CAP.SYSTEM_WRITE}
            needsApproval
          />
        </div>
      ) : null}
      <DataTable<VersionRow>
        columns={columns}
        rows={rows}
        viewKey="workflow_own_versions"
        entityKind="workflow_binding"
        onRowClick={(row) => setOpenId(row.id)}
        rowActions={actions}
        emptyText={text('empty')}
      />
      <Drawer
        open={Boolean(selected)}
        title={selected?.when}
        onClose={() => setOpenId(null)}
        footer={
          selected ? (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px' }}>
              {selected.workflow_template_id ? (
                <Button
                  label={text('openWorkflow')}
                  kind="ghost"
                  onClick={() => onOpenTemplate(selected.workflow_template_id!)}
                />
              ) : null}
              <Button
                label={text(isOwnStageBinding(selected) ? 'useDefault' : 'makeOwn')}
                kind={isOwnStageBinding(selected) ? 'danger' : 'ghost'}
                capability={CAP.WORKFLOWS_WRITE}
                disabled={locked || (!isOwnStageBinding(selected) && !selected.workflow_template_id)}
                onClick={() =>
                  setChange({ kind: isOwnStageBinding(selected) ? 'default' : 'own', row: selected })
                }
              />
            </div>
          ) : null
        }
      >
        {selected ? (
          <ToolFacts
            rows={[
              [text('workflow'), selected.workflow],
              [
                text('status'),
                <Chip
                  key="state"
                  label={selected.state}
                  kind={isOn(selected) ? 'good' : 'neutral'}
                  size="xs"
                />,
              ],
              [text('setBy'), selected.set_by],
            ]}
          />
        ) : null}
      </Drawer>
      {change ? <ChangeDialog {...change} onClose={() => setChange(null)} /> : null}
    </section>
  );
}

function ChangeDialog({
  kind,
  row,
  onClose,
}: {
  kind: StageBindingChange;
  row: VersionRow;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const mutation = useChangeWorkflowStageBinding(useWorkflowScope());
  const text = (key: string) => t(`workflowGaps.versions.${kind}.${key}`);
  const save = () =>
    mutation.mutate(
      { change: kind, row },
      {
        onSuccess: (confirmed) => {
          pushToast(text(confirmed ? 'done' : 'unconfirmed'), confirmed ? 'good' : 'warn');
          onClose();
        },
      },
    );
  return (
    <Modal
      open
      title={text('title')}
      onClose={() => {
        if (!mutation.isPending) onClose();
      }}
      footer={
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px' }}>
          <Button
            label={t('workflowGaps.versions.cancel')}
            kind="ghost"
            disabled={mutation.isPending}
            onClick={onClose}
          />
          <Button
            label={t(`workflowGaps.versions.${kind === 'own' ? 'makeOwn' : 'useDefault'}`)}
            kind={kind === 'own' ? 'primary' : 'danger'}
            capability={CAP.WORKFLOWS_WRITE}
            disabled={mutation.isPending}
            onClick={save}
          />
        </div>
      }
    >
      <p>{fill(text('body'), { name: row.when })}</p>
      {mutation.isError ? (
        <p role="alert">
          {isWorkflowPermissionError(mutation.error)
            ? t('workflowBindings.bindingsModule.permissionMissing')
            : text('failed')}
        </p>
      ) : null}
    </Modal>
  );
}
