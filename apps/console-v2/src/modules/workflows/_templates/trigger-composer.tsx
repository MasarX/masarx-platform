// The "Triggers" dialog of the Template studio. It opens on demand, so templates.tsx loads it lazily.
import { useMemo, useState } from 'react';
import { Button } from '@/components/Button';
import { Chip } from '@/components/Chip';
import { Dot } from '@/components/Dot';
import { StateView } from '@/components/StateView';
import { pushToast } from '@/components/toastStore';
import * as api from '@/lib/api';
import { CAP } from '@/lib/capabilities';
import { useI18n } from '@/lib/i18n';
import {
  discoverFields,
  inferType,
  operatorsFor,
  toJsonLogic,
  type ConditionGroup,
  type Operator,
  valueSamples,
} from '../_bindings/condition-model';
import { useWorkflowWord } from '../_shared/words';
import {
  compactReference,
  displayWorkflowEventLabel,
  useTemplatesT,
  type RecentEvent,
  type WorkflowTemplate,
} from './shared';

type TriggerConditionDraft = {
  field: string;
  operator: Operator | '';
  value: string;
};

function defaultTriggerCondition(events: RecentEvent[]): TriggerConditionDraft {
  const field = discoverFields(events)[0] ?? '';
  const samples = field ? valueSamples(field, events) : [];
  const operator = operatorsFor(inferType(samples))[0] ?? '';
  return { field, operator, value: '' };
}

function operatorOptionsForField(field: string, events: RecentEvent[]): Operator[] {
  if (!field) return [];
  return operatorsFor(inferType(valueSamples(field, events)));
}

function triggerDraftsToConditionNode(conditions: TriggerConditionDraft[]): ConditionGroup {
  return {
    kind: 'group',
    combinator: 'and',
    children: conditions
      .filter((condition) => condition.field && condition.operator)
      .map((condition) => ({
        kind: 'leaf',
        field: condition.field,
        op: condition.operator as Operator,
        value: condition.value,
      })),
  };
}

function triggerDraftsToJsonLogic(conditions: TriggerConditionDraft[]): Record<string, unknown> | null {
  const node = triggerDraftsToConditionNode(conditions);
  if (node.children.length === 0) return null;
  const jsonLogic = toJsonLogic(node);
  return jsonLogic && typeof jsonLogic === 'object' ? (jsonLogic as Record<string, unknown>) : null;
}

export default function TriggerComposerPreview({
  template,
  events,
  onSave,
}: {
  template: WorkflowTemplate;
  events: RecentEvent[];
  onSave: (draft: {
    triggerEvent: string;
    conditions: TriggerConditionDraft[];
    conditionJsonLogic: Record<string, unknown> | null;
  }) => Promise<boolean>;
}) {
  const t = useTemplatesT();
  const word = useWorkflowWord();
  const { t: tRoot, fmtRelative } = useI18n();
  const fieldOptions = useMemo(() => discoverFields(events), [events]);
  const [triggerEvent, setTriggerEvent] = useState(template.trigger);
  const [conditions, setConditions] = useState<TriggerConditionDraft[]>(() => [
    defaultTriggerCondition(events),
  ]);
  const [saveState, setSaveState] = useState<'idle' | 'saving' | 'saved' | 'failed'>('idle');

  const addCondition = () => {
    setConditions((current) => [...current, defaultTriggerCondition(events)]);
  };

  const updateCondition = (index: number, patch: Partial<TriggerConditionDraft>) => {
    setConditions((current) =>
      current.map((condition, i) => {
        if (i !== index) return condition;
        if (patch.field !== undefined && patch.field !== condition.field) {
          const nextOperators = operatorOptionsForField(patch.field, events);
          return {
            ...condition,
            ...patch,
            operator: nextOperators[0] ?? '',
          };
        }
        return { ...condition, ...patch };
      }),
    );
  };

  const removeCondition = (index: number) => {
    setConditions((current) => current.filter((_, i) => i !== index));
  };

  const saveTrigger = async () => {
    setSaveState('saving');
    const ok = await onSave({
      triggerEvent,
      conditions,
      conditionJsonLogic: triggerDraftsToJsonLogic(conditions),
    });
    if (ok) {
      setSaveState('saved');
      pushToast(t('trigger.saved'), 'good');
    } else {
      setSaveState('failed');
    }
  };

  return (
    <div>
      <p className="state__hint">{t('trigger.intro')}</p>
      <div className="wf-trigger-rule">
        <select
          className="dt-inline-input"
          value={triggerEvent}
          onChange={(e) => setTriggerEvent(e.target.value)}
          aria-label={t('trigger.eventAria')}
        >
          {api.getLookups('workflow_binding_event').map((row) => (
            <option key={String(row.value)} value={String(row.value)}>
              {displayWorkflowEventLabel(row.value, word)}
            </option>
          ))}
        </select>
      </div>
      <div className="wf-insp__section-eyebrow" style={{ marginTop: '12px' }}>
        {t('trigger.conditionsHeading')}
      </div>
      {conditions.length === 0 ? (
        <StateView kind="empty" title={t('trigger.noConditionsTitle')} hint={t('trigger.noConditionsHint')} />
      ) : (
        conditions.map((condition, index) => {
          const operatorOptions = operatorOptionsForField(condition.field, events);
          return (
            <div className="wf-trigger-cond" key={`${condition.field}-${index}`}>
              <select
                className="dt-inline-input"
                value={condition.field}
                onChange={(e) => updateCondition(index, { field: e.target.value })}
                aria-label={t('trigger.fieldAria')}
              >
                {fieldOptions.length === 0 ? (
                  <option value="">{t('trigger.noFields')}</option>
                ) : (
                  fieldOptions.map((f) => <option key={f}>{f}</option>)
                )}
              </select>
              <select
                className="dt-inline-input"
                value={condition.operator}
                onChange={(e) => updateCondition(index, { operator: e.target.value as Operator | '' })}
                aria-label={t('trigger.operatorAria')}
              >
                {operatorOptions.map((o) => (
                  <option key={o} value={o}>
                    {tRoot(`workflowBindings.operators.${o}`)}
                  </option>
                ))}
              </select>
              <input
                className="dt-inline-input"
                type="text"
                placeholder={t('trigger.valuePlaceholder')}
                value={condition.value}
                onChange={(e) => updateCondition(index, { value: e.target.value })}
                aria-label={t('trigger.valueAria')}
              />
              <button
                type="button"
                className="icon-btn"
                title={t('trigger.removeTitle')}
                aria-label={t('trigger.removeAria')}
                onClick={() => removeCondition(index)}
              >
                ×
              </button>
            </div>
          );
        })
      )}
      <button
        type="button"
        className="btn btn--ghost btn--sm"
        style={{ marginTop: '6px' }}
        onClick={addCondition}
        disabled={fieldOptions.length === 0}
      >
        {t('trigger.addCondition')}
      </button>
      <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: '10px' }}>
        <Button
          label={t('trigger.apply')}
          iconName="save"
          kind="primary"
          capability={CAP.WORKFLOWS_WRITE}
          disabled={saveState === 'saving'}
          onClick={saveTrigger}
        />
        {saveState !== 'idle' ? (
          <span className="state__hint" role="status">
            {saveState === 'saving'
              ? t('trigger.saving')
              : saveState === 'saved'
                ? t('trigger.saved')
                : t('trigger.notSaved')}
          </span>
        ) : null}
      </div>
      <div className="wf-insp__section-eyebrow" style={{ marginTop: '14px' }}>
        {t('trigger.testHeading')}
      </div>
      <div className="wf-recent-events">
        {events.slice(0, 4).map((e) => (
          <div key={e.id} className="wf-recent-event-row" style={{ flexWrap: 'wrap' }}>
            <Dot kind={e.matched_template === template.id ? 'good' : 'neutral'} />
            <span className="mono" style={{ minWidth: '70px' }}>
              {compactReference(e.id)}
            </span>
            <span style={{ flex: '1 1 160px' }}>{displayWorkflowEventLabel(e.event, word)}</span>
            <span className="mono" style={{ fontSize: '11px', color: 'var(--ink-3)' }}>
              <bdi>{fmtRelative(e.received_at)}</bdi>
            </span>
            <Chip
              label={e.matched_template === template.id ? t('trigger.matches') : t('trigger.noMatch')}
              kind={e.matched_template === template.id ? 'good' : 'neutral'}
              size="xs"
            />
          </div>
        ))}
      </div>
    </div>
  );
}
