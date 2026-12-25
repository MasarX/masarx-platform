// Ask for a change to a setting with real controls. The code stays available, and both edit
// the same value, so what is sent is exactly what the code shows. The approval step is the
// caller's: it decides between asking for approval and applying, as before.
import { useId, useState } from 'react';
import { Button } from '@/components/Button';
import { Chip } from '@/components/Chip';
import { StateView } from '@/components/StateView';
import type { SettingsChangePreviewResult } from '@/components/SettingsChangeForm';
import { CAP } from '@/lib/capabilities';
import { humanizeToken } from '@/lib/display-text';
import { fill, useI18n, type Translate } from '@/lib/i18n';
import type { ScopeType } from '@/types/domain';
import {
  isRecord,
  settingCode,
  settingLeaves,
  settingLevel,
  settingPathLabel,
  withSettingValue,
  type SettingLeaf,
} from './setting-labels';
import { SettingScalar } from './setting-value';

// Past this many values the code is easier to scan than the controls.
const MAX_CONTROLS = 40;

interface ChangeArgs {
  scopeType: ScopeType;
  value: string;
  justification: string;
}

/**
 * The levels a request can really go to: the ones with an item in the active scope. Without an
 * item the request would go to the global level. Only a platform user may write global and
 * resource values (`resolve_settings_scope_context_v1`).
 */
export function requestableLevels(
  levels: ScopeType[],
  idOf: (level: ScopeType) => string,
  isPlatformUser: boolean,
): ScopeType[] {
  return levels.filter(
    (level) =>
      (isPlatformUser || (level !== 'global' && level !== 'resource')) &&
      (level === 'global' || Boolean(idOf(level))),
  );
}

export interface SettingChangeFormProps {
  category: string;
  levels: ScopeType[];
  defaultLevel?: ScopeType;
  /** Leave out when the value is hidden from this person; only the code is shown then. */
  initialValue?: unknown;
  canAutoApply?: boolean;
  writeCapabilities?: string[];
  onClose: () => void;
  onSubmit: (args: ChangeArgs & { dryRun: boolean }) => Promise<SettingsChangePreviewResult | undefined>;
  onApply?: (args: ChangeArgs) => Promise<unknown>;
}

function parseCode(code: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(code) as unknown };
  } catch {
    return { ok: false };
  }
}

/** The impact arrives as `tenant · <id>` or `global · all tenants`; the id means nothing to a person. */
function impactText(blastRadius: string, t: Translate): string {
  const [scopeType = '', reach] = blastRadius.split(' · ');
  if (!/^[a-z]+$/.test(scopeType)) return humanizeToken(blastRadius, t('shell.settingsForm.notConfigured'));
  const level = settingLevel(scopeType, t);
  return reach === 'all tenants' ? `${level} · ${t('platformSettings.everyTenant')}` : level;
}

function isTextList(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((item) => typeof item === 'string' && !item.includes(','))
  );
}

function splitList(text: string): string[] {
  return text
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

function LeafControl({
  leaf,
  label,
  onChange,
  onValidity,
}: {
  leaf: SettingLeaf;
  label: string;
  onChange: (next: unknown) => void;
  onValidity: (valid: boolean) => void;
}) {
  const { t } = useI18n();
  const id = useId();
  // What is being typed. It is used only while it still stands for the stored value, so an
  // edit made in the code replaces it.
  const [draft, setDraft] = useState<string | null>(null);
  // Kept from the first render: clearing a list must not turn its control into a note.
  const [startedAsList] = useState(() => isTextList(leaf.value));
  const { value } = leaf;

  if (typeof value === 'boolean') {
    return (
      <div className="field">
        <label style={{ display: 'flex', alignItems: 'center', gap: '8px', minHeight: '24px' }}>
          <input type="checkbox" checked={value} onChange={(event) => onChange(event.target.checked)} />
          <bdi>{label}</bdi>
        </label>
      </div>
    );
  }
  if (typeof value === 'number') {
    const empty = draft !== null && draft.trim() === '';
    const current = draft !== null && (empty || Number(draft) === value) ? draft : String(value);
    return (
      <div className="field">
        <label htmlFor={id} className="field__label">
          <bdi>{label}</bdi>
        </label>
        <input
          id={id}
          type="number"
          step="any"
          value={current}
          aria-invalid={empty || undefined}
          aria-describedby={empty ? `${id}-error` : undefined}
          onChange={(event) => {
            const text = event.target.value;
            setDraft(text);
            const valid = text.trim() !== '' && Number.isFinite(Number(text));
            onValidity(valid);
            if (valid) onChange(Number(text));
          }}
        />
        {empty ? (
          <span id={`${id}-error`} className="field__hint" style={{ color: 'var(--danger)' }}>
            {t('platformSettings.numberNeeded')}
          </span>
        ) : null}
      </div>
    );
  }
  if (typeof value === 'string') {
    return (
      <div className="field">
        <label htmlFor={id} className="field__label">
          <bdi>{label}</bdi>
        </label>
        <input
          id={id}
          type="text"
          dir="auto"
          value={value}
          onChange={(event) => onChange(event.target.value)}
        />
      </div>
    );
  }
  if (Array.isArray(value) && (isTextList(value) || (startedAsList && value.length === 0))) {
    const text = value.join(', ');
    const current = draft !== null && splitList(draft).join(', ') === text ? draft : text;
    return (
      <div className="field">
        <label htmlFor={id} className="field__label">
          <bdi>{label}</bdi>
        </label>
        <input
          id={id}
          type="text"
          dir="ltr"
          value={current}
          aria-describedby={`${id}-hint`}
          onChange={(event) => {
            setDraft(event.target.value);
            onChange(splitList(event.target.value));
          }}
        />
        <span id={`${id}-hint`} className="field__hint">
          {t('platformSettings.listHint')}
        </span>
      </div>
    );
  }
  return (
    <div className="field">
      <span className="field__label">
        <bdi>{label}</bdi>
      </span>
      <SettingScalar value={value} />
      <span className="field__hint">{t('platformSettings.editInCode')}</span>
    </div>
  );
}

function ChangeList({ from, to }: { from: unknown; to: unknown }) {
  const { t } = useI18n();
  // `undefined` means the earlier value is not known here, so no "Previous" is claimed.
  const known = from !== undefined;
  const before = new Map((known ? settingLeaves(from) : []).map((leaf) => [leaf.path.join('\u0000'), leaf]));
  const after = new Map(settingLeaves(to).map((leaf) => [leaf.path.join('\u0000'), leaf]));
  const rows = [...new Set([...before.keys(), ...after.keys()])].filter(
    (key) =>
      settingCode(before.get(key)?.value) !== settingCode(after.get(key)?.value) ||
      !before.has(key) ||
      !after.has(key),
  );
  if (rows.length === 0) return <p className="state__hint">{t('platformSettings.noChange')}</p>;
  return (
    <div className="kvgrid" data-testid="setting-change-list">
      {rows.map((key) => {
        const path = (after.get(key) ?? before.get(key))!.path;
        return (
          <div key={key} className="kvgrid__row">
            <span style={{ fontSize: '12px' }}>
              <bdi>{path.length ? settingPathLabel(path, t) : t('platformConfig.configModule.setting')}</bdi>
            </span>
            <span className="kvgrid__val" style={{ display: 'grid', gap: '4px', minWidth: 0 }}>
              {known ? (
                <span>
                  {t('shell.settingsForm.previous')}:{' '}
                  {before.has(key) ? (
                    <SettingScalar value={before.get(key)!.value} />
                  ) : (
                    t('platformSettings.notSet')
                  )}
                </span>
              ) : null}
              <span>
                {t('shell.settingsForm.proposed')}:{' '}
                {after.has(key) ? (
                  <SettingScalar value={after.get(key)!.value} />
                ) : (
                  t('platformSettings.removed')
                )}
              </span>
            </span>
          </div>
        );
      })}
    </div>
  );
}

export function SettingChangeForm({
  category,
  levels,
  defaultLevel,
  initialValue,
  canAutoApply = false,
  writeCapabilities = [CAP.SETTINGS_WRITE, CAP.SYSTEM_WRITE],
  onClose,
  onSubmit,
  onApply,
}: SettingChangeFormProps) {
  const fieldId = useId();
  const { t } = useI18n();
  const hidden = initialValue === undefined;
  const [scopeType, setScopeType] = useState<ScopeType>(
    defaultLevel && levels.includes(defaultLevel) ? defaultLevel : (levels[0] ?? 'tenant'),
  );
  const [value, setValue] = useState(() => settingCode(initialValue ?? ''));
  const [justification, setJustification] = useState('');
  const [preview, setPreview] = useState<SettingsChangePreviewResult | null>(null);
  const [submitError, setSubmitError] = useState('');
  const [invalidPaths, setInvalidPaths] = useState<string[]>([]);
  // A code edit remounts the controls, so none keeps half-typed text from before it.
  const [codeEdits, setCodeEdits] = useState(0);

  const parsed = parseCode(value);
  const leaves = parsed.ok ? settingLeaves(parsed.value) : [];
  const showControls = !hidden && parsed.ok && leaves.length <= MAX_CONTROLS;
  const blocked = showControls && invalidPaths.length > 0;

  const changeValue = (next: string) => {
    setValue(next);
    // An impact preview speaks only for the value it was made from.
    setPreview(null);
  };

  const run = async (action: () => Promise<unknown>) => {
    setSubmitError('');
    try {
      const result = await action();
      if (!result) setSubmitError(t('shell.settingsForm.notSubmittedReview'));
      return result;
    } catch (err) {
      setSubmitError((err as Error).message || t('shell.settingsForm.notSubmitted'));
      return undefined;
    }
  };

  if (levels.length === 0) {
    return (
      <div data-testid="change-request-form">
        <StateView
          kind="empty"
          title={t('platformSettings.noLevelTitle')}
          hint={t('platformSettings.noLevelHint')}
        />
      </div>
    );
  }

  const args = { scopeType, value, justification };
  const autoApply = canAutoApply && onApply;

  return (
    <div data-testid="change-request-form">
      <p className="state__hint">
        {autoApply ? t('shell.settingsForm.autoApplyHint') : t('shell.settingsForm.reviewHint')}
      </p>
      <div className="field">
        <label htmlFor={`${fieldId}-level`} className="field__label">
          {t('platformSettings.level')}
        </label>
        <select
          id={`${fieldId}-level`}
          value={scopeType}
          onChange={(event) => {
            setScopeType(event.target.value as ScopeType);
            setPreview(null);
          }}
        >
          {levels.map((level) => (
            <option key={level} value={level}>
              {settingLevel(level, t)}
            </option>
          ))}
        </select>
      </div>

      {showControls
        ? leaves.map((leaf) => {
            const key = leaf.path.join('.');
            return (
              <LeafControl
                key={`${codeEdits}:${key}`}
                leaf={leaf}
                label={
                  leaf.path.length ? settingPathLabel(leaf.path, t) : t('platformConfig.configModule.setting')
                }
                onChange={(next) =>
                  changeValue(settingCode(withSettingValue(parsed.ok ? parsed.value : null, leaf.path, next)))
                }
                onValidity={(valid) =>
                  setInvalidPaths((current) =>
                    valid ? current.filter((path) => path !== key) : [...new Set([...current, key])],
                  )
                }
              />
            );
          })
        : null}
      {!parsed.ok ? <p className="state__hint">{t('platformSettings.codeInvalid')}</p> : null}

      <details open={!showControls || undefined} style={{ marginBottom: '12px' }}>
        <summary
          style={{ cursor: 'pointer', color: 'var(--accent-ink)', fontSize: '12px', padding: '4px 0' }}
        >
          {t('platformSettings.editCode')}
        </summary>
        <div className="field">
          <label htmlFor={`${fieldId}-code`} className="field__label">
            {t('shell.settingsForm.proposedSettings')}
          </label>
          <textarea
            id={`${fieldId}-code`}
            dir="ltr"
            rows={isRecord(initialValue) ? 8 : 4}
            style={{ fontFamily: 'var(--font-mono)', fontSize: '11.5px', width: '100%' }}
            value={value}
            onChange={(event) => {
              changeValue(event.target.value);
              setInvalidPaths([]);
              setCodeEdits((count) => count + 1);
            }}
          />
        </div>
      </details>

      <div className="field">
        <label htmlFor={`${fieldId}-reason`} className="field__label">
          {t('shell.settingsForm.reason')}
        </label>
        <input
          id={`${fieldId}-reason`}
          type="text"
          placeholder={t('shell.settingsForm.reasonPlaceholder')}
          value={justification}
          onChange={(event) => setJustification(event.target.value)}
        />
      </div>

      {preview ? (
        <div style={{ marginTop: '10px', display: 'grid', gap: '8px' }} data-testid="setting-impact-preview">
          <div className="eyebrow">{t('platformSettings.whatWouldChange')}</div>
          <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
            <Chip
              label={fill(t('shell.settingsForm.estimatedImpact'), {
                impact: impactText(preview.blast_radius, t),
              })}
              kind="warn"
              size="xs"
            />
            <Chip
              label={
                preview.approval_required
                  ? t('shell.settingsForm.approvalNeeded')
                  : t('shell.settingsForm.readyToApply')
              }
              kind={preview.approval_required ? 'warn' : 'good'}
              size="xs"
            />
            <Chip label={t('shell.settingsForm.checked')} kind="info" size="xs" />
            {preview.justification ? (
              <Chip
                label={fill(t('shell.settingsForm.reasonChip'), {
                  reason: preview.justification.slice(0, 32),
                })}
                size="xs"
              />
            ) : null}
          </div>
          {preview.diff ? (
            <ChangeList
              from={
                preview.diff.from == null ||
                preview.diff.from === 'previous' ||
                preview.diff.from === 'current'
                  ? initialValue
                  : preview.diff.from
              }
              to={preview.diff.to}
            />
          ) : null}
        </div>
      ) : null}
      {submitError ? (
        <div role="alert" className="state__hint" style={{ color: 'var(--danger)', marginTop: '10px' }}>
          {submitError}
        </div>
      ) : null}

      <div
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          justifyContent: 'flex-end',
          gap: '8px',
          marginTop: '12px',
        }}
      >
        <Button label={t('common.cancel')} kind="ghost" onClick={onClose} />
        <Button
          label={t('shell.settingsForm.preview')}
          iconName="search"
          anyCapabilities={writeCapabilities}
          disabled={blocked}
          onClick={() =>
            void run(() => onSubmit({ ...args, dryRun: true })).then((result) => {
              if (result) setPreview(result as SettingsChangePreviewResult);
            })
          }
        />
        <Button
          label={autoApply ? t('shell.settingsForm.apply') : t('shell.settingsForm.submit')}
          iconName="check"
          kind="primary"
          anyCapabilities={writeCapabilities}
          disabled={blocked}
          onClick={() => void run(() => (autoApply ? autoApply(args) : onSubmit({ ...args, dryRun: false })))}
        />
      </div>
      <p className="state__hint" style={{ marginTop: '8px' }}>
        {t('shell.settingsForm.category')} <bdi className="mono">{category}</bdi>
      </p>
    </div>
  );
}
