// Every business action MasarX knows, and whether the workflow it starts can be changed.
import { useMemo, useState } from 'react';
import { Chip, type ChipKind } from '@/components/Chip';
import { DataTable, type DataTableColumn } from '@/components/DataTable';
import { Drawer } from '@/components/Drawer';
import { StateView } from '@/components/StateView';
import type { WorkflowStartEvent } from '@/lib/data-source/workflow-gaps';
import { useI18n } from '@/lib/i18n';
import { useWorkflowStageBindings, useWorkflowStartEvents } from '@/lib/workflow-gaps-queries';
import { ToolFacts } from '@/modules/platform/tool-tabs';
import { businessActionName, businessStageName, workflowName } from '../_shared/workflow-names';
import { isOn } from './own-versions';
import { useWorkflowScope } from './workflow-scope';

const CHOICE: Record<string, [key: 'open' | 'policy' | 'fixed', kind: ChipKind]> = {
  workflow_configurable: ['open', 'good'],
  policy_only: ['policy', 'info'],
  not_configurable: ['fixed', 'neutral'],
};

interface ActionRow extends WorkflowStartEvent {
  id: string;
  event: string;
  choice: string;
  kind: ChipKind;
}

export function BusinessActions() {
  const { t, locale, fmtNumber } = useI18n();
  const text = (key: string) => t(`workflowGaps.actions.${key}`);
  const list = useWorkflowStartEvents();
  const [openKey, setOpenKey] = useState<string | null>(null);
  const rows = useMemo<ActionRow[]>(
    () =>
      (list.data ?? []).map((row) => {
        const [key, kind] = CHOICE[row.configurability_status] ?? CHOICE.not_configurable!;
        return {
          ...row,
          id: row.binding_key,
          event: businessActionName(row.binding_key, t, locale),
          choice: t(`workflowGaps.actions.${key}`),
          kind,
        };
      }),
    [list.data, t, locale],
  );
  const selected = rows.find((row) => row.id === openKey) ?? null;

  if (list.isPending) return <StateView kind="loading" />;
  if (list.isError) {
    return <StateView kind="error" title={text('loadFailed')} onRetry={() => void list.refetch()} />;
  }

  const choiceChip = (row: ActionRow) => <Chip label={row.choice} kind={row.kind} size="xs" />;
  const columns: Array<DataTableColumn<ActionRow>> = [
    { key: 'event', label: text('event'), sortable: true, filterable: true, phone: 'name' },
    {
      key: 'registered_stage_count',
      label: text('steps'),
      type: 'number',
      align: 'right',
      sortable: true,
      phone: 'detail',
      render: (raw) => fmtNumber(Number(raw) || 0),
    },
    {
      key: 'choice',
      label: text('change'),
      sortable: true,
      filterable: true,
      phone: 'status',
      render: (_raw, row) => choiceChip(row),
    },
  ];

  return (
    <section data-testid="workflow-business-actions">
      <DataTable<ActionRow>
        columns={columns}
        rows={rows}
        viewKey="workflow_business_actions"
        entityKind="workflow_business_action"
        onRowClick={(row) => setOpenKey(row.id)}
        emptyText={text('empty')}
      />
      <Drawer open={Boolean(selected)} title={selected?.event} onClose={() => setOpenKey(null)}>
        {selected ? (
          <>
            <ToolFacts rows={[[text('change'), choiceChip(selected)]]} />
            <ActionSteps bindingKey={selected.binding_key} />
          </>
        ) : null}
      </Drawer>
    </section>
  );
}

function ActionSteps({ bindingKey }: { bindingKey: string }) {
  const { t, locale } = useI18n();
  const list = useWorkflowStageBindings(useWorkflowScope());
  if (list.isPending) return <StateView kind="loading" />;
  if (list.isError) {
    return (
      <StateView
        kind="error"
        title={t('workflowGaps.actions.stepsFailed')}
        onRetry={() => void list.refetch()}
      />
    );
  }
  const steps = list.data.filter((row) => row.binding_key === bindingKey);
  if (!steps.length) return <StateView kind="empty" title={t('workflowGaps.actions.stepsEmpty')} />;
  return (
    <ToolFacts
      rows={steps.map((row) => [
        businessStageName(row.stage_key, t, locale, row.stage_label),
        <span key={row.stage_key} style={{ display: 'inline-flex', flexWrap: 'wrap', gap: '6px' }}>
          {row.workflow_template_id
            ? workflowName(row.workflow_template_name || row.workflow_template_id, t, locale)
            : t('workflowGaps.versions.noWorkflow')}
          <Chip
            label={t(`workflowGaps.${isOn(row) ? 'on' : 'off'}`)}
            kind={isOn(row) ? 'good' : 'neutral'}
            size="xs"
          />
        </span>,
      ])}
    />
  );
}
