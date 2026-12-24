// _recent-activity-list.tsx: recent activity to open, problems first.
import { useState, type CSSProperties } from 'react';
import { Chip } from '@/components/Chip';
import { StateView } from '@/components/StateView';
import { useI18n } from '@/lib/i18n';
import { stepName } from './_names';
import type { RecentActivity, useRecentActivity } from './_recent-activity';
import { InsightsTabs } from './_tabs';

const ITEM_STYLE: CSSProperties = { display: 'block', width: '100%', textAlign: 'start' };
const NAME_STYLE: CSSProperties = { flex: 1, minWidth: 0, overflowWrap: 'anywhere' };
const LIST_STYLE: CSSProperties = { listStyle: 'none', margin: 0, padding: 0 };

export interface RecentActivityListProps {
  recent: ReturnType<typeof useRecentActivity>;
  activeId: string;
  onSelect: (reference: string) => void;
}

export function RecentActivityList({ recent, activeId, onSelect }: RecentActivityListProps) {
  const { t, tCount, locale, fmtRelative } = useI18n();
  const [chosenTab, setChosenTab] = useState<string | null>(null);
  const problems = recent.items.filter((item) => item.failed);
  const tab = chosenTab ?? (problems.length > 0 ? 'problems' : 'recent');
  const shown = tab === 'problems' ? problems : recent.items;

  if (recent.isLoading) {
    return <StateView kind="loading" hint={t('insightsTraces.recent.loading')} />;
  }
  if (recent.isError) {
    return <StateView kind="error" hint={t('insightsTraces.recent.loadError')} onRetry={recent.refetch} />;
  }

  const row = (item: RecentActivity) => (
    <li key={item.reference}>
      <button
        type="button"
        className={`run-row${item.reference === activeId ? ' is-active' : ''}`}
        style={ITEM_STYLE}
        aria-current={item.reference === activeId ? 'true' : undefined}
        onClick={() => onSelect(item.reference)}
      >
        <span className="run-row__head">
          <span className="run-row__driver" style={NAME_STYLE}>
            {stepName(item.code, t, locale)}
          </span>
          {item.failed ? <Chip label={t('insightsTraces.recent.problem')} kind="danger" size="xs" /> : null}
        </span>
        <span className="run-row__meta">
          <bdi style={{ overflowWrap: 'anywhere' }}>{item.reference}</bdi>
          <span>{fmtRelative(item.at)}</span>
          <span>{tCount('insightsTraces.recent.steps', item.steps)}</span>
        </span>
      </button>
    </li>
  );

  return (
    <InsightsTabs
      label={t('insightsTraces.recent.title')}
      value={tab}
      onChange={setChosenTab}
      tabs={[
        { key: 'problems', label: t('insightsTraces.recent.problems'), count: problems.length },
        { key: 'recent', label: t('insightsTraces.recent.recent'), count: recent.items.length },
      ]}
    >
      {recent.isPartial ? (
        <p className="state__hint" role="status" style={{ padding: '8px 14px' }}>
          {t('insightsTraces.recent.partial')}
        </p>
      ) : null}
      {shown.length > 0 ? (
        <ul style={LIST_STYLE} data-testid="traces-recent-list">
          {shown.map(row)}
        </ul>
      ) : (
        <StateView
          kind="empty"
          title={t(`insightsTraces.recent.${tab === 'problems' ? 'noProblems' : 'noRecent'}`)}
          hint={t('insightsTraces.tracesModule.pasteAnActivityReference')}
        />
      )}
    </InsightsTabs>
  );
}
