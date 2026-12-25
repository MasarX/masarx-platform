// _tabs.tsx: the tab row the Insights screens share. Radix gives the roles, arrow
// keys and panel links; the look is the shared `.tabs` style.
import type { CSSProperties, ReactNode } from 'react';
import * as Tabs from '@radix-ui/react-tabs';
import { useI18n } from '@/lib/i18n';

// The tabs sit inside a full-height page: the row stays put and the panel scrolls.
const ROOT_STYLE: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  flex: 1,
  minHeight: 0,
  minWidth: 0,
};
const PANEL_STYLE: CSSProperties = { flex: 1, minHeight: 0, minWidth: 0, overflow: 'auto' };

export interface InsightsTab {
  key: string;
  label: string;
  count?: number;
}

export interface InsightsTabsProps {
  tabs: InsightsTab[];
  value: string;
  onChange: (next: string) => void;
  label: string;
  children: ReactNode;
}

/** Renders the tab row and one panel, `children`, for the active tab. */
export function InsightsTabs({ tabs, value, onChange, label, children }: InsightsTabsProps) {
  const { dir, fmtNumber } = useI18n();
  return (
    <Tabs.Root dir={dir} value={value} onValueChange={onChange} style={ROOT_STYLE}>
      <Tabs.List className="tabs" aria-label={label}>
        {tabs.map((tab) => (
          <Tabs.Trigger
            key={tab.key}
            value={tab.key}
            className={`tabs__tab${tab.key === value ? ' is-active' : ''}`}
          >
            {tab.count == null ? tab.label : `${tab.label} · ${fmtNumber(tab.count)}`}
          </Tabs.Trigger>
        ))}
      </Tabs.List>
      <Tabs.Content value={value} style={PANEL_STYLE}>
        {children}
      </Tabs.Content>
    </Tabs.Root>
  );
}
