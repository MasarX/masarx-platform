// A resolved setting as plain rows, with the stored code one click away.
import type { ReactNode } from 'react';
import { Chip } from '@/components/Chip';
import { useI18n } from '@/lib/i18n';
import {
  isRecord,
  settingCode,
  settingField,
  settingLeaves,
  settingPathLabel,
  settingValueText,
} from './setting-labels';

const LARGE_SETTING_CODE_LENGTH = 1200;

export function SettingScalar({ value }: { value: unknown }): ReactNode {
  const { t, fmtNumber, tCount } = useI18n();
  if (value == null || value === '') return <span>{t('platformSettings.notSet')}</span>;
  if (typeof value === 'boolean') {
    return (
      <Chip
        label={t(value ? 'platformSettings.yes' : 'platformSettings.no')}
        kind={value ? 'good' : 'neutral'}
        size="xs"
      />
    );
  }
  if (typeof value === 'number') return <bdi>{fmtNumber(value, { maximumSignificantDigits: 21 })}</bdi>;
  if (Array.isArray(value)) {
    if (value.length === 0) return <span>{t('platformSettings.none')}</span>;
    if (value.some((item) => item !== null && typeof item === 'object')) {
      return <span>{tCount('platformSettings.itemCount', value.length)}</span>;
    }
    return (
      <span style={{ display: 'flex', flexWrap: 'wrap', gap: '4px' }}>
        {value.map((item, index) => (
          <Chip
            key={`${index}-${String(item)}`}
            label={
              <bdi>{typeof item === 'number' ? fmtNumber(item) : settingValueText(String(item), t)}</bdi>
            }
            size="xs"
          />
        ))}
      </span>
    );
  }
  if (typeof value === 'object') return <span>{t('platformSettings.none')}</span>;
  return <bdi style={{ overflowWrap: 'anywhere' }}>{settingValueText(String(value), t)}</bdi>;
}

export function SettingCode({ value, testId }: { value: unknown; testId?: string }) {
  const { t } = useI18n();
  return (
    <details style={{ marginTop: '8px' }}>
      <summary style={{ cursor: 'pointer', color: 'var(--accent-ink)', fontSize: '12px', padding: '4px 0' }}>
        {t('platformSettings.showCode')}
      </summary>
      <pre
        className="mono"
        dir="ltr"
        data-testid={testId}
        style={{
          background: 'var(--paper-3)',
          padding: '10px',
          borderRadius: '4px',
          fontSize: '11.5px',
          overflow: 'auto',
          maxHeight: '280px',
        }}
      >
        {settingCode(value)}
      </pre>
    </details>
  );
}

function SettingRow({ label, children }: { label: ReactNode; children: ReactNode }) {
  return (
    <div className="kvgrid__row">
      <span style={{ fontSize: '12px', overflowWrap: 'anywhere' }}>{label}</span>
      <span className="kvgrid__val" style={{ minWidth: 0 }}>
        {children}
      </span>
    </div>
  );
}

/** Large settings show what they hold instead of every value. */
function SettingSummary({ value }: { value: Record<string, unknown> | unknown[] }) {
  const { t, tCount } = useI18n();
  const entries = Array.isArray(value) ? [] : Object.entries(value);
  return (
    <div className="kvgrid" data-testid="resolved-value-summary">
      <SettingRow label={t('platformConfig.resolvedValuePanel.largeSavedPolicyValue')}>
        {Array.isArray(value)
          ? tCount('platformSettings.itemCount', value.length)
          : tCount('platformSettings.fieldCount', entries.length)}
      </SettingRow>
      {entries.map(([key, child]) => (
        <SettingRow key={key} label={<bdi>{settingField(key, t)}</bdi>}>
          {Array.isArray(child) ? (
            tCount('platformSettings.itemCount', child.length)
          ) : isRecord(child) ? (
            tCount('platformSettings.fieldCount', Object.keys(child).length)
          ) : (
            <SettingScalar value={child} />
          )}
        </SettingRow>
      ))}
    </div>
  );
}

export function SettingValue({ value }: { value: unknown }) {
  const { t } = useI18n();
  const large = settingCode(value).length > LARGE_SETTING_CODE_LENGTH;
  const leaves = settingLeaves(value);
  const single = leaves.length === 1 && leaves[0]!.path.length === 0;
  return (
    <div>
      {large && (Array.isArray(value) || isRecord(value)) ? (
        <SettingSummary value={value} />
      ) : single ? (
        <div style={{ fontSize: '14px' }}>
          <SettingScalar value={value} />
        </div>
      ) : (
        <div className="kvgrid" data-testid="setting-value">
          {leaves.map((leaf) => (
            <SettingRow key={leaf.path.join('.')} label={<bdi>{settingPathLabel(leaf.path, t)}</bdi>}>
              <SettingScalar value={leaf.value} />
            </SettingRow>
          ))}
        </div>
      )}
      <SettingCode value={value} testId="resolved-value-json" />
    </div>
  );
}
