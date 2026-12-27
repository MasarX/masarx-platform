// Work that went out of date and needs a person: how many records, why, and one action that leads to the fix.
// Renders nothing while no record is affected, so it clears itself once the last one is handled.
import type { ReactNode } from 'react';
import { useI18n } from '@/lib/i18n';

export function UpgradeNotice({
  affected,
  title,
  why,
  action,
  testId,
}: {
  affected: number;
  title: string;
  /** Read on demand, so the notice stays one line. */
  why: string;
  action?: ReactNode;
  testId?: string;
}) {
  const { t } = useI18n();
  if (affected < 1) return null;
  return (
    <div className="stale-banner" data-testid={testId}>
      <span role="status">{title}</span>
      <details>
        <summary>{t('upgradeNotice.why')}</summary>
        {why}
      </details>
      {action}
    </div>
  );
}
