// Shared by the network screens: stored codes shown as words, and view tabs with counts.
import { useCallback, useEffect, useRef, type KeyboardEvent, type ReactNode } from 'react';
import { Chip, type ChipKind } from '@/components/Chip';
import { lookupRow } from '@/lib/api';
import { Sparkline } from '@/components/Sparkline';
import { useI18n } from '@/lib/i18n';
import { readUrlParam, useUrlSource } from '@/lib/url-params';

export type NetworkLabel = (category: string, value: string | null | undefined) => string;

/** Last resort for a code nobody has named: `cold_chain` reads "Cold chain". */
function sentenceCase(value: string): string {
  const words = value
    .replace(/[._-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/**
 * Names a stored code in the app language. English shows the tenant's lookup
 * label first; lookup rows hold no Arabic, so Arabic reads the catalog first.
 */
export function useNetworkLabel(): NetworkLabel {
  const { t, locale } = useI18n();
  return useCallback(
    (category, value) => {
      const code = String(value ?? '').trim();
      if (!code) return '—';
      const catalog = t(`networkLabels.${category}.${code}`, '');
      const lookup = lookupRow(category, code)?.label ?? '';
      const label = locale === 'ar' ? catalog || lookup : lookup || catalog;
      return label || sentenceCase(code);
    },
    [t, locale],
  );
}

/** A status chip: tone from the lookup row, words from `useNetworkLabel`. */
export function NetworkChip({
  category,
  value,
  prefix,
  tone,
  className,
}: {
  category: string;
  value: string | null | undefined;
  /** Names the field when several chips sit together, such as "Listing". */
  prefix?: string;
  tone?: ChipKind;
  className?: string;
}) {
  const label = useNetworkLabel();
  if (!value) return <span>—</span>;
  const text = label(category, value);
  return (
    <Chip
      label={prefix ? `${prefix} · ${text}` : text}
      kind={tone ?? (lookupRow(category, value)?.tone as ChipKind | undefined) ?? 'neutral'}
      size="xs"
      className={className}
    />
  );
}

/** Country name for an ISO code; anything else is shown as stored. */
export function countryName(code: string | null | undefined, locale: string): string {
  if (!code) return '—';
  if (!/^[A-Za-z]{2}$/.test(code)) return code;
  return new Intl.DisplayNames([locale], { type: 'region' }).of(code.toUpperCase()) ?? code;
}

/** A calendar date with its year and no time of day. */
export const DATE_ONLY: Intl.DateTimeFormatOptions = { year: 'numeric', month: 'short', day: 'numeric' };

export interface ViewTab<K extends string = string> {
  key: K;
  label: ReactNode;
  count?: number;
  testId?: string;
}

/** The view strip above a table. Arrow keys, Home and End move between views. */
export function ViewTabs<K extends string>({
  tabs,
  active,
  onChange,
  ariaLabel,
}: {
  tabs: ReadonlyArray<ViewTab<K>>;
  active: K;
  onChange: (key: K) => void;
  ariaLabel: string;
}) {
  const { fmtNumber, dir } = useI18n();
  const buttons = useRef(new Map<K, HTMLButtonElement>());

  function onKeyDown(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    const forward = dir === 'rtl' ? 'ArrowLeft' : 'ArrowRight';
    const back = dir === 'rtl' ? 'ArrowRight' : 'ArrowLeft';
    const last = tabs.length - 1;
    const next =
      event.key === forward
        ? index === last
          ? 0
          : index + 1
        : event.key === back
          ? index === 0
            ? last
            : index - 1
          : event.key === 'Home'
            ? 0
            : event.key === 'End'
              ? last
              : null;
    const target = next == null ? undefined : tabs[next];
    if (!target) return;
    event.preventDefault();
    onChange(target.key);
    buttons.current.get(target.key)?.focus();
  }

  return (
    <div className="tabs" role="tablist" aria-label={ariaLabel}>
      {tabs.map((tab, index) => (
        <button
          key={tab.key}
          ref={(node) => {
            if (node) buttons.current.set(tab.key, node);
            else buttons.current.delete(tab.key);
          }}
          type="button"
          role="tab"
          aria-selected={active === tab.key}
          tabIndex={active === tab.key ? 0 : -1}
          className={`tabs__tab ${active === tab.key ? 'is-active' : ''}`}
          onClick={() => onChange(tab.key)}
          onKeyDown={(event) => onKeyDown(event, index)}
          data-testid={tab.testId}
        >
          <span>{tab.label}</span>
          {tab.count == null ? null : (
            <>
              {' '}
              <bdi className="mono">{fmtNumber(tab.count)}</bdi>
            </>
          )}
        </button>
      ))}
    </div>
  );
}

/**
 * A trend line in normal flow. `Sparkline` pins itself to the corner of a KPI
 * tile, so anywhere else it needs a box that puts it back in place.
 */
export function TrendLine({ values, scale = 1 }: { values: number[]; scale?: number }) {
  return (
    <div dir="ltr" style={{ width: 64 * scale, height: 22 * scale }}>
      <div
        style={{
          position: 'relative',
          top: -8 * scale,
          left: 8 * scale,
          width: 64,
          height: 22,
          transform: `scale(${scale})`,
          transformOrigin: 'left top',
        }}
      >
        <Sparkline values={values} />
      </div>
    </div>
  );
}

/** Opens the row named by `?focus=` once it has loaded, once per address. */
export function useOpenFocusedRow<T extends { id: string }>(
  rows: readonly T[],
  open: (row: T) => void,
  enabled = true,
): void {
  const focus = readUrlParam('focus', useUrlSource());
  const openedRef = useRef<string | null>(null);
  useEffect(() => {
    if (!focus) openedRef.current = null;
    if (!enabled || !focus || openedRef.current === focus) return;
    const row = rows.find((candidate) => candidate.id === focus);
    if (!row) return;
    openedRef.current = focus;
    open(row);
  }, [enabled, focus, open, rows]);
}
