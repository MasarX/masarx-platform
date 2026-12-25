import { useId, useState, type ReactNode } from 'react';
import { Button } from '@/components/Button';
import { Chip } from '@/components/Chip';
import { LadderViz } from '@/components/LadderViz';
import { StateView } from '@/components/StateView';
import { CAP } from '@/lib/capabilities';
import { useI18n } from '@/lib/i18n';
import { useWorkflowWord, workflowEventLabel } from '@/modules/workflows/_shared/words';
import { conditionWords } from './words';

type PanelTab = 'rule' | 'ladder' | 'test' | 'history';
const TABS: PanelTab[] = ['rule', 'ladder', 'test', 'history'];

export interface BindingPanelProps {
  event: string;
  templateName: string;
  priority: number;
  condition: Record<string, unknown> | null;
  statusChip: ReactNode;
  ladder: Parameters<typeof LadderViz>[0]['resolution'];
  recentEvents: Array<{ id: string; receivedAt: string; matches: boolean }>;
  dispatches: Array<{ id: string; createdAt: string; outcome: ReactNode; runId: string }>;
  onOpenTemplate: () => void;
  onEditCondition: () => void;
  onOpenDecisions: () => void;
  onOpenRun: (runId: string) => void;
}

const ROW = {
  display: 'flex',
  alignItems: 'center',
  gap: '8px',
  padding: '6px 14px',
  flexWrap: 'wrap',
} as const;

export function BindingPanel(props: BindingPanelProps) {
  const { t, fmtDateTime, fmtNumber } = useI18n();
  const [tab, setTab] = useState<PanelTab>('rule');
  const id = useId();
  const text = (key: string) => t(`workflowBindings.rules.${key}`);
  const word = useWorkflowWord();
  const label = (key: string) => t(`workflowBindings.bindingsModule.${key}`);
  return (
    <div>
      <div style={ROW}>
        <strong>{workflowEventLabel(props.event, word)}</strong>
        {props.statusChip}
        <bdi className="mono" style={{ color: 'var(--ink-3)', fontSize: '11px', overflowWrap: 'anywhere' }}>
          {props.event}
        </bdi>
      </div>
      <div className="wf-insp__tabs" role="tablist" aria-label={text('panelTabs')}>
        {TABS.map((key) => (
          <button
            key={key}
            type="button"
            role="tab"
            id={`${id}-${key}`}
            aria-selected={tab === key}
            aria-controls={`${id}-panel`}
            className={`wf-insp__tab ${tab === key ? 'is-active' : ''}`}
            onClick={() => setTab(key)}
          >
            {text(`tab.${key}`)}
          </button>
        ))}
      </div>
      <div role="tabpanel" id={`${id}-panel`} aria-labelledby={`${id}-${tab}`} style={{ paddingTop: '8px' }}>
        {tab === 'rule' ? (
          <>
            <div className="kvgrid">
              <div className="kvgrid__row">
                <span className="kvgrid__key">{text('onlyIf')}</span>
                <span className="kvgrid__val">{conditionWords(props.condition, t)}</span>
              </div>
              <div className="kvgrid__row">
                <span className="kvgrid__key">{text('runThis')}</span>
                <span className="kvgrid__val">
                  <button type="button" className="btn btn--ghost btn--sm" onClick={props.onOpenTemplate}>
                    {props.templateName}
                  </button>
                </span>
              </div>
              <div className="kvgrid__row">
                <span className="kvgrid__key">{label('priority')}</span>
                <span className="kvgrid__val">{fmtNumber(props.priority)}</span>
              </div>
            </div>
            <div style={ROW}>
              <Button
                label={label('editConditionVisually')}
                iconName="edit"
                kind="ghost"
                capability={CAP.WORKFLOWS_WRITE}
                onClick={props.onEditCondition}
              />
            </div>
            <details style={{ padding: '0 14px 8px' }}>
              <summary>{text('savedData')}</summary>
              <pre className="wf-code-block" dir="ltr" data-testid="wf-binding-cond-pre">
                {JSON.stringify(props.condition ?? {}, null, 2)}
              </pre>
            </details>
          </>
        ) : null}
        {tab === 'ladder' ? (
          <div style={{ padding: '0 14px 8px' }}>
            <LadderViz resolution={props.ladder} />
          </div>
        ) : null}
        {tab === 'test' ? (
          props.recentEvents.length ? (
            <div className="wf-recent-events">
              {props.recentEvents.map((event) => (
                <div key={event.id} className="wf-recent-event-row">
                  <bdi className="mono" style={{ flex: 1, minWidth: 0, overflowWrap: 'anywhere' }}>
                    {event.id}
                  </bdi>
                  <bdi style={{ color: 'var(--ink-3)', fontSize: '12px' }}>
                    {event.receivedAt ? fmtDateTime(event.receivedAt) : '—'}
                  </bdi>
                  <Chip
                    label={event.matches ? text('wouldRun') : text('skipped')}
                    kind={event.matches ? 'good' : 'neutral'}
                    size="xs"
                  />
                </div>
              ))}
            </div>
          ) : (
            <StateView kind="empty" title={text('noEvents')} hint={text('noEventsHint')} />
          )
        ) : null}
        {tab === 'history' ? (
          <>
            {props.dispatches.length ? (
              props.dispatches.map((dispatch) => (
                <div key={dispatch.id} style={ROW}>
                  <bdi style={{ flex: 1 }}>{fmtDateTime(dispatch.createdAt)}</bdi>
                  {dispatch.outcome}
                  {dispatch.runId ? (
                    <Button
                      label={label('openRun')}
                      kind="ghost"
                      size="sm"
                      onClick={() => props.onOpenRun(dispatch.runId)}
                    />
                  ) : null}
                </div>
              ))
            ) : (
              <StateView kind="empty" title={text('noHistory')} hint={text('noHistoryHint')} />
            )}
            <div style={ROW}>
              <Button
                label={label('decisionEvidence')}
                iconName="right"
                kind="ghost"
                onClick={props.onOpenDecisions}
              />
            </div>
          </>
        ) : null}
      </div>
    </div>
  );
}
