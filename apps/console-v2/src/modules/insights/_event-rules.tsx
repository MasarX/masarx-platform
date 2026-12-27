// _event-rules.tsx: which workflow starts when an event is recorded (`domain_event_policy`).
import { useMemo, useState } from 'react';
import { Button } from '@/components/Button';
import { DataTable, type DataTableColumn } from '@/components/DataTable';
import {
  RuleLoadState,
  RuleSaveBar,
  RuleSource,
  toastRuleResult,
  WorkflowChoiceNote,
  WorkflowSelect,
} from '@/components/RuleParts';
import { StateView } from '@/components/StateView';
import { useDrawer } from '@/hooks/useOverlay';
import { CAP } from '@/lib/capabilities';
import {
  EVENT_TYPE_PATTERN,
  readEventRules,
  removeEventRule,
  setEventRule,
  type EventRule,
} from '@/lib/event-rule-policy';
import { useI18n } from '@/lib/i18n';
import { useCapability, useIdentity } from '@/lib/identity';
import {
  RULE_WRITE_CAPABILITIES,
  useRuleSetting,
  useWorkflowOptions,
  type RuleSaveResult,
} from '@/lib/integration-rules';
import { NamedCode } from './_cells';
import { eventName } from './_names';

const ROOT = 'integrationRules.events';

/** `rule` is null for a new rule. `known` offers the events already seen. */
function EventRuleForm({
  tenantId,
  rule,
  known,
  onDone,
}: {
  tenantId: string;
  rule: EventRule | null;
  known: string[];
  onDone: () => void;
}) {
  const { t, locale } = useI18n();
  const setting = useRuleSetting('domain_event_policy', 'tenant', tenantId);
  const choices = useWorkflowOptions();
  const [code, setCode] = useState(rule?.event_type ?? '');
  const [workflow, setWorkflow] = useState(rule?.workflow ?? '');
  const [removing, setRemoving] = useState(false);
  const eventType = rule ? rule.event_type : code.trim().toLowerCase();

  function problem(): string | null {
    if (removing) return null;
    if (!EVENT_TYPE_PATTERN.test(eventType)) return t(`${ROOT}.badCode`);
    if (!rule && readEventRules(setting.value).some((row) => row.event_type === eventType)) {
      return t(`${ROOT}.duplicate`);
    }
    if (!workflow) return t('integrationRules.chooseWorkflow');
    if (workflow === rule?.workflow) return t('integrationRules.noChange');
    return null;
  }

  function onSaved(result: RuleSaveResult) {
    toastRuleResult(result, t);
    onDone();
  }

  return (
    <div style={{ textAlign: 'start' }} data-testid="event-rule-form">
      <RuleSource setting={setting} inheritedHint={t(`${ROOT}.inheritedHint`)} />
      {rule ? (
        <p style={{ marginBottom: 12 }}>
          <NamedCode name={eventName(rule.event_type, t, locale)} code={rule.event_type} />
        </p>
      ) : (
        <label className="field">
          <span className="field__label">{t(`${ROOT}.code`)}</span>
          <input
            dir="ltr"
            list="event-rule-codes"
            value={code}
            onChange={(event) => setCode(event.target.value)}
          />
          <datalist id="event-rule-codes">
            {known.map((value) => (
              <option key={value} value={value}>
                {eventName(value, t, locale)}
              </option>
            ))}
          </datalist>
          <span className="field__hint">{t(`${ROOT}.codeHint`)}</span>
        </label>
      )}
      {removing ? (
        <p role="alert" style={{ marginBottom: 12 }}>
          {t(`${ROOT}.removeConfirm`)}
        </p>
      ) : (
        <>
          <WorkflowSelect
            label={t(`${ROOT}.workflow`)}
            value={workflow}
            onChange={setWorkflow}
            choices={choices}
            emptyLabel={t('integrationRules.chooseWorkflow')}
          />
          <WorkflowChoiceNote choices={choices} />
        </>
      )}
      {rule ? (
        <Button
          label={t(removing ? `${ROOT}.keep` : `${ROOT}.remove`)}
          iconName={removing ? undefined : 'trash'}
          kind="ghost"
          anyCapabilities={RULE_WRITE_CAPABILITIES}
          onClick={() => setRemoving((prev) => !prev)}
        />
      ) : null}
      <div style={{ marginTop: 12 }}>
        <RuleSaveBar
          setting={setting}
          problem={problem()}
          confirmLabel={removing && !setting.needsApproval ? t(`${ROOT}.removeYes`) : undefined}
          edit={(current) =>
            removing ? removeEventRule(current, eventType) : setEventRule(current, eventType, workflow)
          }
          onSaved={onSaved}
        />
      </div>
    </div>
  );
}

export function EventRules({ known }: { known: string[] }) {
  const { t, locale } = useI18n();
  const { scope, currentTenantId } = useIdentity();
  const tenantId = scope.tenant?.id ?? currentTenantId() ?? null;
  const canRead = useCapability(CAP.SETTINGS_READ);
  const setting = useRuleSetting('domain_event_policy', 'tenant', tenantId, canRead);
  const choices = useWorkflowOptions();
  const drawer = useDrawer();
  const rows = useMemo(() => readEventRules(setting.value), [setting.value]);

  const columns = useMemo<Array<DataTableColumn<EventRule>>>(() => {
    const workflowName = (row: EventRule) => {
      if (!row.workflow) return t(`${ROOT}.noWorkflow`);
      const match = choices.options.find((entry) => entry.id === row.workflow || entry.name === row.workflow);
      return match?.name || t(`${ROOT}.unknownWorkflow`);
    };
    return [
      {
        key: 'event_type',
        label: t(`${ROOT}.event`),
        phone: 'name',
        sortable: true,
        filterable: true,
        searchText: (row) => eventName(row.event_type, t, locale),
        render: (raw) => <NamedCode name={eventName(raw, t, locale)} code={String(raw ?? '')} />,
      },
      {
        key: 'workflow',
        label: t(`${ROOT}.workflow`),
        phone: 'detail',
        sortable: true,
        searchText: workflowName,
        render: (_raw, row) => workflowName(row),
      },
    ];
  }, [t, locale, choices.options]);

  if (!canRead) return <StateView kind="denied" capability={CAP.SETTINGS_READ} />;
  if (!tenantId) return <StateView kind="empty" title={t(`${ROOT}.noTenant`)} />;
  if (setting.query.isError) {
    return (
      <StateView kind="error" hint={t(`${ROOT}.loadError`)} onRetry={() => void setting.query.refetch()} />
    );
  }
  if (!setting.query.isSuccess) return <RuleLoadState setting={setting} />;

  const openRule = (rule: EventRule | null) =>
    drawer.open({
      title: t(rule ? `${ROOT}.editTitle` : `${ROOT}.addTitle`),
      body: <EventRuleForm tenantId={tenantId} rule={rule} known={known} onDone={drawer.close} />,
    });

  return (
    <>
      <div className="view-bar">
        <RuleSource setting={setting} inheritedHint={t(`${ROOT}.inheritedHint`)} />
        <div className="view-bar__spacer" />
        <Button
          label={t(`${ROOT}.add`)}
          iconName="plus"
          kind="primary"
          anyCapabilities={RULE_WRITE_CAPABILITIES}
          onClick={() => openRule(null)}
        />
      </div>
      <DataTable<EventRule>
        columns={columns}
        rows={rows}
        viewKey="domain_event_rules"
        entityKind="event_rule"
        onRowClick={openRule}
        rowActions={[{ label: t(`${ROOT}.edit`), icon: 'edit', onClick: openRule }]}
        emptyText={t(`${ROOT}.empty`)}
      />
      {drawer.node}
    </>
  );
}
