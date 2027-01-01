// One setting of the organization: the value that counts, where it comes from, a form to
// change it and a way back to the platform default.
import { useState, type FormEvent } from 'react';
import { Button } from '@/components/Button';
import { Chip } from '@/components/Chip';
import type { SettingsChangePreviewResult } from '@/components/SettingsChangeForm';
import { pushToast } from '@/components/toastStore';
import { useModal } from '@/hooks/useOverlay';
import type { OrganizationSettingRow } from '@/lib/api';
import type { EffectiveSettingHierarchy } from '@/lib/data-source/settings-hierarchy';
import { CAP } from '@/lib/capabilities';
import { fill, useI18n } from '@/lib/i18n';
import { scopeT } from '@/lib/i18n-catalog';
import { useApplySettingsValue, useProposeSettingsChange } from '@/lib/queries';
import { useGovernEffectiveSetting, useResetOrganizationSetting } from './_organization-settings-queries';
import { SettingChangeForm } from './setting-change-form';
import { isRecord, settingName } from './setting-labels';
import { SettingValue } from './setting-value';
import {
  ORGANIZATION_SETTING_EDITORS,
  settingChoiceLabel,
  type Draft,
  type OrganizationSettingEditor,
} from './organization-setting-editors';

const REFUSED: Record<string, string> = {
  'organization_setting:unknown_currency': 'refused.currency',
  'organization_setting:unknown_timezone': 'refused.timeZone',
  'organization_setting:invalid_email_domain': 'domainsNeeded',
  'organization_setting:invalid_company_details': 'refused.company',
  'tax_number:invalid': 'refused.taxNumber',
  'organization_setting:in_use': 'refused.inUse',
};

function problemKey(error: unknown): string {
  return REFUSED[error instanceof Error ? error.message : ''] ?? 'saveFailed';
}

function CurrentValue({ row }: { row: OrganizationSettingRow }) {
  const { t, locale } = useI18n();
  if (row.value_redacted)
    return <p className="state__hint">{t('platformConfig.configModule.valueHidden')}</p>;
  const { value } = row;
  if (row.category === 'organization_business_profile') {
    const filled = isRecord(value) ? Object.entries(value).filter(([, field]) => field) : [];
    if (filled.length === 0) return <p className="field__hint">{t('platformSettings.notSet')}</p>;
    return (
      <div className="kvgrid">
        {filled.map(([key, field]) => (
          <div className="kvgrid__row" key={key}>
            <span>{t(`platformOrganizationSettings.company.${key}`)}</span>
            <bdi style={{ overflowWrap: 'anywhere' }}>{String(field)}</bdi>
          </div>
        ))}
      </div>
    );
  }
  if (row.category === 'organization_sign_in_policy') {
    const domains =
      isRecord(value) && Array.isArray(value.allowed_email_domains) ? value.allowed_email_domains : [];
    if (domains.length === 0)
      return <p style={{ margin: 0 }}>{t('platformOrganizationSettings.anyDomain')}</p>;
    return (
      <span style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
        {domains.map((domain) => (
          <Chip key={String(domain)} size="xs" label={<bdi dir="ltr">{String(domain)}</bdi>} />
        ))}
      </span>
    );
  }
  const choice = settingChoiceLabel(row.category, value, locale);
  return choice ? (
    <p style={{ margin: 0, fontSize: 14 }}>
      <bdi>{choice}</bdi>
    </p>
  ) : (
    <SettingValue value={value} />
  );
}

function EditForm({
  editor,
  row,
  organizationId,
  onDone,
}: {
  editor: OrganizationSettingEditor;
  row: OrganizationSettingRow;
  organizationId: string;
  onDone: () => void;
}) {
  const { t: translate } = useI18n();
  const t = scopeT(translate, 'platformOrganizationSettings');
  const apply = useApplySettingsValue();
  const [draft, setDraft] = useState<Draft>(() => editor.toDraft(row.value));
  const [problem, setProblem] = useState('');
  const value = editor.toValue(draft);
  const unchanged = JSON.stringify(value) === JSON.stringify(editor.toValue(editor.toDraft(row.value)));

  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (value === null || unchanged || apply.isPending) return;
    setProblem('');
    try {
      await apply.mutateAsync({ category: row.category, scope: { tenant: { id: organizationId } }, value });
      pushToast(t('saved'), 'good');
      onDone();
    } catch (error) {
      setProblem(t(problemKey(error)));
    }
  };

  return (
    <form onSubmit={(event) => void save(event)} noValidate style={{ maxInlineSize: 480 }}>
      <fieldset disabled={apply.isPending} style={{ border: 0, padding: 0, margin: 0, minInlineSize: 0 }}>
        <editor.Fields draft={draft} onChange={setDraft} />
      </fieldset>
      {problem ? (
        <p role="alert" className="field__hint" style={{ color: 'var(--danger)' }}>
          {problem}
        </p>
      ) : null}
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
        <Button
          type="submit"
          kind="primary"
          iconName="check"
          label={t(apply.isPending ? 'saving' : 'save')}
          disabled={value === null || unchanged || apply.isPending}
        />
        <Button kind="ghost" label={translate('common.cancel')} onClick={onDone} />
      </div>
    </form>
  );
}

function InheritancePath({ hierarchy }: { hierarchy: EffectiveSettingHierarchy }) {
  const { t: translate, locale } = useI18n();
  const t = scopeT(translate, 'platformOrganizationSettings');
  if (!hierarchy.winning_node_id || hierarchy.lineage.length === 0) return null;
  const labelFor = (step: EffectiveSettingHierarchy['lineage'][number]) =>
    (locale === 'ar' ? step.label_ar : step.label_en) ??
    t(step.layer === 'system' ? 'platformDefault' : 'ownValue');
  const governing = hierarchy.lineage.find((step) => step.node_id === hierarchy.lock_node_id);
  return (
    <div data-testid="organization-setting-inheritance" style={{ marginBlockStart: 'var(--s-3)' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--s-2)', marginBlockEnd: 'var(--s-2)' }}>
        <span className="field__label">{t('inheritance')}</span>
      </div>
      <ol style={{ listStyle: 'none', padding: 0, margin: 0, display: 'grid', gap: 'var(--s-1)' }}>
        {hierarchy.lineage.map((step) => {
          const label = labelFor(step);
          const winner = hierarchy.winning_node_id === step.node_id;
          return (
            <li
              key={`${step.node_id}-${step.depth}`}
              style={{ display: 'flex', flexWrap: 'wrap', gap: 'var(--s-2)', alignItems: 'center' }}
            >
              <bdi style={{ flex: 1, overflowWrap: 'anywhere' }}>{label}</bdi>
              <Chip
                size="xs"
                kind={winner ? 'good' : 'neutral'}
                label={t(winner ? 'effective' : 'inherits')}
              />
              {step.is_pinned ? <Chip size="xs" kind="info" label={t('pinned')} /> : null}
              {step.is_locked ? <Chip size="xs" kind="warn" label={t('locked')} /> : null}
            </li>
          );
        })}
      </ol>
      {hierarchy.locked && governing ? (
        <p className="field__hint" style={{ marginBlockStart: 'var(--s-2)', marginBlockEnd: 0 }}>
          {fill(t('lockedBy'), { layer: labelFor(governing) })}
        </p>
      ) : hierarchy.inherited ? (
        <p className="field__hint" style={{ marginBlockStart: 'var(--s-2)', marginBlockEnd: 0 }}>
          {t('inheritedHint')}
        </p>
      ) : null}
    </div>
  );
}

export function OrganizationSettingCard({
  row,
  hierarchy,
  organizationId,
  editing,
  onEdit,
}: {
  row: OrganizationSettingRow;
  hierarchy?: EffectiveSettingHierarchy | null;
  organizationId: string;
  /** One card is open at a time, so a view keeps one main button. */
  editing: boolean;
  onEdit: (category: string | null) => void;
}) {
  const { t: translate } = useI18n();
  const t = scopeT(translate, 'platformOrganizationSettings');
  const modal = useModal();
  const propose = useProposeSettingsChange();
  const apply = useApplySettingsValue();
  const reset = useResetOrganizationSetting();
  const govern = useGovernEffectiveSetting();
  const editor = ORGANIZATION_SETTING_EDITORS[row.category];
  const name = settingName(row.category, translate);
  const own = row.in_force === 'tenant';
  // Company details have no platform default to go back to.
  const canReset = own && !row.requires_approval && row.platform_value !== null;
  const local = hierarchy?.lineage.find((step) => step.node_id === hierarchy.target_node_id);
  const canGovern = hierarchy?.can_govern && local?.has_value && row.can_change && !row.requires_approval;
  const canChange = row.can_change && !hierarchy?.locked;
  const toggleGovernance = (kind: 'lock' | 'pin') => {
    if (!hierarchy || !local || !canGovern || govern.isPending) return;
    const isLocked = kind === 'lock' ? !local.is_locked : local.is_locked;
    const isPinned = kind === 'pin' ? !local.is_pinned : local.is_pinned;
    govern.mutate(
      { category: row.category, nodeId: hierarchy.target_node_id, isLocked, isPinned },
      {
        onSuccess: () => pushToast(t('governanceSaved'), 'good'),
        onError: () => pushToast(t('saveFailed'), 'danger'),
      },
    );
  };

  const openGenericForm = () => {
    const scope = { tenant: { id: organizationId } };
    modal.open({
      title: name,
      body: (
        <SettingChangeForm
          category={row.category}
          levels={['tenant']}
          initialValue={row.value_redacted ? undefined : row.value}
          canAutoApply={!row.requires_approval}
          writeCapabilities={[CAP.SETTINGS_WRITE, CAP.SYSTEM_WRITE]}
          onClose={() => modal.close()}
          onSubmit={async ({ value, justification, dryRun }) => {
            try {
              const result = (await propose.mutateAsync({
                category: row.category,
                scope,
                value: JSON.parse(value),
                dryRun,
                justification,
              })) as SettingsChangePreviewResult;
              if (!dryRun) {
                pushToast(t('requested'), 'good');
                modal.close();
              }
              return result;
            } catch {
              return undefined;
            }
          }}
          onApply={async ({ value, justification }) => {
            try {
              const result = await apply.mutateAsync({
                category: row.category,
                scope,
                value: JSON.parse(value),
                justification,
              });
              pushToast(t('saved'), 'good');
              modal.close();
              return result;
            } catch {
              return undefined;
            }
          }}
        />
      ),
    });
  };

  const confirmReset = () =>
    modal.open({
      title: t('resetTitle'),
      body: <p>{fill(t('resetBody'), { name })}</p>,
      footer: (
        <>
          <Button kind="ghost" label={translate('common.cancel')} onClick={() => modal.close()} />
          <Button
            kind="primary"
            label={t('reset')}
            onClick={() => {
              modal.close();
              reset.mutate(
                { category: row.category },
                {
                  onSuccess: () => pushToast(t('resetDone'), 'good'),
                  onError: (error) => pushToast(t(problemKey(error)), 'danger'),
                },
              );
            }}
          />
        </>
      ),
    });

  return (
    <section className="card" data-testid={`organization-setting-${row.category}`} aria-label={name}>
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, marginBlockEnd: 10 }}>
        <h2 style={{ margin: 0, fontSize: 14 }}>
          <bdi>{name}</bdi>
        </h2>
        {row.category === 'organization_business_profile' ? null : (
          <Chip size="xs" kind={own ? 'info' : 'neutral'} label={t(own ? 'ownValue' : 'platformDefault')} />
        )}
        {row.requires_approval ? <Chip size="xs" kind="warn" label={t('needsApproval')} /> : null}
        {canGovern && local && !editing ? (
          <>
            <Button
              size="sm"
              kind="ghost"
              disabled={govern.isPending}
              label={t(local.is_locked ? 'unlock' : 'lock')}
              onClick={() => toggleGovernance('lock')}
            />
            <Button
              size="sm"
              kind="ghost"
              disabled={govern.isPending}
              label={t(local.is_pinned ? 'unpin' : 'pin')}
              onClick={() => toggleGovernance('pin')}
            />
          </>
        ) : null}
        <span style={{ flex: 1 }} />
        {editing ? null : (
          <>
            {canReset ? (
              <Button
                size="sm"
                kind="ghost"
                label={t('reset')}
                disabled={!canChange || reset.isPending}
                onClick={confirmReset}
              />
            ) : null}
            <Button
              size="sm"
              iconName="edit"
              label={t(row.requires_approval ? 'requestChange' : 'change')}
              ariaLabel={fill(t(row.requires_approval ? 'requestChangeOf' : 'changeOf'), { name })}
              disabled={!canChange}
              title={canChange ? undefined : t('cannotChange')}
              onClick={() => (editor ? onEdit(row.category) : openGenericForm())}
            />
          </>
        )}
      </div>
      {editing && editor && canChange ? (
        <EditForm editor={editor} row={row} organizationId={organizationId} onDone={() => onEdit(null)} />
      ) : (
        <CurrentValue row={row} />
      )}
      {hierarchy ? <InheritancePath hierarchy={hierarchy} /> : null}
      {modal.node}
    </section>
  );
}
