// RuleParts.tsx: the parts shared by the request handling, event rule and client update forms.
import { useState } from 'react';
import { Button } from './Button';
import { Chip } from './Chip';
import { StateView } from './StateView';
import { pushToast } from './toastStore';
import { useI18n } from '@/lib/i18n';
import {
  RULE_WRITE_CAPABILITIES,
  ruleSaveFailure,
  type RuleRecord,
  type RuleSaveResult,
  type useRuleSetting,
  type useWorkflowOptions,
} from '@/lib/integration-rules';

type RuleSetting = ReturnType<typeof useRuleSetting>;
type WorkflowChoices = ReturnType<typeof useWorkflowOptions>;

export function RuleSource({ setting, inheritedHint }: { setting: RuleSetting; inheritedHint: string }) {
  const { t } = useI18n();
  return (
    <div style={{ marginBottom: 12 }}>
      <Chip
        label={t(setting.isOwn ? 'integrationRules.own' : 'integrationRules.inherited')}
        kind={setting.isOwn ? 'info' : 'neutral'}
        size="xs"
      />
      {setting.isOwn ? null : <p className="field__hint">{inheritedHint}</p>}
    </div>
  );
}

export function WorkflowSelect({
  label,
  value,
  onChange,
  choices,
  emptyLabel,
  allowEmpty = false,
}: {
  label: string;
  value: string;
  onChange: (next: string) => void;
  choices: WorkflowChoices;
  emptyLabel: string;
  /** The empty answer can be picked again after another one. */
  allowEmpty?: boolean;
}) {
  const { t } = useI18n();
  const match = choices.options.find((row) => row.id === value || row.name === value);
  return (
    <label className="field">
      <span className="field__label">{label}</span>
      <select
        value={match?.id ?? value}
        disabled={!choices.available || choices.isError || choices.isLoading}
        onChange={(event) => onChange(event.target.value)}
      >
        {!value || allowEmpty ? <option value="">{emptyLabel}</option> : null}
        {value && !match ? <option value={value}>{t('integrationRules.otherWorkflow')}</option> : null}
        {choices.options.map((row) => (
          <option key={row.id} value={row.id}>
            {row.name || t('integrationRules.events.unknownWorkflow')}
          </option>
        ))}
      </select>
    </label>
  );
}

export function WorkflowChoiceNote({ choices }: { choices: WorkflowChoices }) {
  const { t } = useI18n();
  if (!choices.available) return <p className="field__hint">{t('integrationRules.workflowsDenied')}</p>;
  if (choices.isError)
    return (
      <p className="field__hint" role="alert">
        {t('integrationRules.workflowsError')}
      </p>
    );
  return null;
}

/** The reason, any refusal and the save button. The caller says what to write and what comes after. */
export function RuleSaveBar({
  setting,
  problem,
  confirmLabel,
  edit,
  onSaved,
}: {
  setting: RuleSetting;
  /** Why the form cannot be saved yet, in words. */
  problem: string | null;
  /** Names the button when saving does something other than keep an edit. */
  confirmLabel?: string;
  edit: (current: RuleRecord, isOwn: boolean) => RuleRecord | Promise<RuleRecord>;
  onSaved: (result: RuleSaveResult) => void;
}) {
  const { t } = useI18n();
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);

  async function submit() {
    const stop = problem ?? (reason.trim() ? null : t('integrationRules.reasonMissing'));
    setError(stop);
    if (stop) return;
    try {
      onSaved(await setting.save(edit, reason.trim()));
    } catch (failure) {
      setError(t(`integrationRules.failure.${ruleSaveFailure(failure)}`));
    }
  }

  return (
    <>
      <label className="field">
        <span className="field__label">{t('integrationRules.reason')}</span>
        <input value={reason} onChange={(event) => setReason(event.target.value)} maxLength={500} />
      </label>
      {setting.needsApproval ? <p className="field__hint">{t('integrationRules.approvalHint')}</p> : null}
      {error ? (
        <p role="alert" style={{ color: 'var(--danger)', fontSize: 12.5 }}>
          {error}
        </p>
      ) : null}
      <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 12 }}>
        <Button
          label={
            confirmLabel ?? t(setting.needsApproval ? 'integrationRules.sendForApproval' : 'common.save')
          }
          kind="primary"
          anyCapabilities={RULE_WRITE_CAPABILITIES}
          disabled={setting.saving || !setting.ready}
          onClick={() => void submit()}
        />
      </div>
    </>
  );
}

export function RuleLoadState({ setting }: { setting: RuleSetting }) {
  return setting.query.isError ? (
    <StateView kind="error" onRetry={() => void setting.query.refetch()} />
  ) : (
    <StateView kind="loading" />
  );
}

export function toastRuleResult(result: RuleSaveResult, t: ReturnType<typeof useI18n>['t']) {
  if (result.outcome === 'requested') pushToast(t('integrationRules.requested'), 'info');
  else pushToast(t('integrationRules.saved'), 'good');
}
