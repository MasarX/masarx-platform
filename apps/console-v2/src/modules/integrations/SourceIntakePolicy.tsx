// SourceIntakePolicy.tsx: how one intake source answers a request and which workflow it starts.
//
// These are the parts of `webhook_ingest_policy` that intake acts on. The old `webhook_rules`
// table is not edited here because intake does not read it.
import { useState } from 'react';
import {
  RuleLoadState,
  RuleSaveBar,
  RuleSource,
  toastRuleResult,
  WorkflowChoiceNote,
  WorkflowSelect,
} from '@/components/RuleParts';
import { StateView } from '@/components/StateView';
import { pushToast } from '@/components/toastStore';
import * as api from '@/lib/api';
import { CAP } from '@/lib/capabilities';
import { fill, useI18n, type Translate } from '@/lib/i18n';
import { useCapability } from '@/lib/identity';
import {
  ACK_MODES,
  FIXED_INTENTS,
  hidesSignatureCheck,
  readIntakePolicy,
  restoreSignatureCheck,
  writeIntakePolicy,
  type AckMode,
  type IntakePolicyForm,
  type SignatureState,
} from '@/lib/intake-policy';
import {
  asRecord,
  asText,
  useRuleSetting,
  useWorkflowOptions,
  type RuleSaveResult,
} from '@/lib/integration-rules';

const ROOT = 'integrationRules.intake';

function requestName(intent: string, t: Translate): string {
  const key = `${ROOT}.requests.${intent.replaceAll('.', '-')}`;
  const label = t(key);
  return label === key ? fill(t(`${ROOT}.requests.other`), { code: intent }) : label;
}

function problemOf(form: IntakePolicyForm, initial: IntakePolicyForm, t: Translate): string | null {
  if (!/^[A-Za-z0-9-]+$/.test(form.idHeader)) return t(`${ROOT}.badHeader`);
  if (!/^[^\s.]+(\.[^\s.]+)*$/.test(form.idPath)) return t(`${ROOT}.badPath`);
  if (JSON.stringify(form) === JSON.stringify(initial)) return t('integrationRules.noChange');
  return null;
}

type Setting = ReturnType<typeof useRuleSetting>;

function IntakeForm({
  sourceId,
  setting,
  onDone,
}: {
  sourceId: string;
  setting: Setting;
  onDone: () => void;
}) {
  const { t } = useI18n();
  const choices = useWorkflowOptions();
  const [initial] = useState(() => readIntakePolicy(setting.value));
  const [form, setForm] = useState(initial);
  const needsOwnCopy = !setting.isOwn && hidesSignatureCheck(setting.value);
  const patch = (next: Partial<IntakePolicyForm>) => setForm((prev) => ({ ...prev, ...next }));
  const find = (ref: string) => choices.options.find((row) => row.id === ref || row.name === ref);

  function onSaved(result: RuleSaveResult) {
    const stored = result.stored ? readIntakePolicy(result.stored) : null;
    // The server swaps a workflow that does not fit the request, so say so when it did.
    const swapped =
      stored &&
      Object.entries(form.workflows).some(
        ([intent, ref]) =>
          ref !== (initial.workflows[intent] ?? '') &&
          find(stored.workflows[intent] ?? '')?.id !== find(ref)?.id,
      );
    if (swapped) pushToast(t(`${ROOT}.kept`), 'warn');
    else toastRuleResult(result, t);
    onDone();
  }

  return (
    <div style={{ textAlign: 'start' }} data-testid="source-intake-form">
      <RuleSource
        setting={setting}
        inheritedHint={t(`${ROOT}.${needsOwnCopy ? 'saveSourceFirst' : 'inheritedHint'}`)}
      />
      <label className="field">
        <span className="field__label">{t(`${ROOT}.reply`)}</span>
        <select value={form.ackMode} onChange={(event) => patch({ ackMode: event.target.value as AckMode })}>
          {ACK_MODES.map((mode) => (
            <option key={mode} value={mode}>
              {t(`${ROOT}.replyModes.${mode}`)}
            </option>
          ))}
        </select>
        {asText(asRecord(setting.value.ack).response_mapping_id) ? (
          <span className="field__hint">{t(`${ROOT}.replyTemplate`)}</span>
        ) : null}
      </label>
      <label className="field">
        <span className="field__label">{t(`${ROOT}.idHeader`)}</span>
        <input
          dir="ltr"
          value={form.idHeader}
          onChange={(event) => patch({ idHeader: event.target.value.trim() })}
        />
      </label>
      <label className="field">
        <span className="field__label">{t(`${ROOT}.idPath`)}</span>
        <input
          dir="ltr"
          value={form.idPath}
          onChange={(event) => patch({ idPath: event.target.value.trim() })}
        />
      </label>
      <p className="field__hint" style={{ marginBottom: 12 }}>
        {t(`${ROOT}.idHint`)}
      </p>
      <WorkflowSelect
        label={t(`${ROOT}.defaultWorkflow`)}
        value={form.defaultWorkflow}
        onChange={(defaultWorkflow) => patch({ defaultWorkflow })}
        choices={choices}
        emptyLabel={t('integrationRules.chooseWorkflow')}
      />
      {Object.entries(form.workflows)
        .filter(([intent]) => !FIXED_INTENTS.includes(intent))
        .map(([intent, ref]) => (
          <WorkflowSelect
            key={intent}
            label={fill(t(`${ROOT}.requestWorkflow`), { request: requestName(intent, t) })}
            value={ref}
            onChange={(next) => patch({ workflows: { ...form.workflows, [intent]: next } })}
            choices={choices}
            emptyLabel={t(`${ROOT}.sameAsDefault`)}
          />
        ))}
      <WorkflowChoiceNote choices={choices} />
      <p className="field__hint" style={{ marginBottom: 12 }}>
        {t(`${ROOT}.fixed`)}
      </p>
      <RuleSaveBar
        setting={setting}
        problem={needsOwnCopy ? t(`${ROOT}.saveSourceFirst`) : problemOf(form, initial, t)}
        edit={async (current, isOwn) => {
          const source = await api.ui_get_resource_v1<SignatureState>('webhook_source_directory', sourceId);
          return writeIntakePolicy(restoreSignatureCheck(current, source, isOwn), initial, form, find);
        }}
        onSaved={onSaved}
      />
    </div>
  );
}

export function SourceIntakePolicy({ sourceId, onDone }: { sourceId: string; onDone: () => void }) {
  const canRead = useCapability(CAP.SETTINGS_READ);
  const setting = useRuleSetting('webhook_ingest_policy', 'source', sourceId, canRead);
  if (!canRead) return <StateView kind="denied" capability={CAP.SETTINGS_READ} />;
  if (!setting.query.isSuccess) return <RuleLoadState setting={setting} />;
  return <IntakeForm sourceId={sourceId} setting={setting} onDone={onDone} />;
}
