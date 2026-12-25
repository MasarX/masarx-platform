// _api-gateway.filter-bar.tsx: one filter bar for every tab of API request intake.
import { useId, useState } from 'react';
import { Button } from '@/components/Button';
import { useI18n } from '@/lib/i18n';
import { getRangeOptions, type RangeKey } from './_shared';

export type ApiGatewayFilterKey = 'range' | 'status' | 'routePack' | 'source' | 'rateLimited';
export type StatusClassFilter = '' | '2xx' | '3xx' | '4xx' | '5xx';

const RANGES = new Set<RangeKey>(['1h', '24h', '7d', 'all']);
const STATUS_CLASSES = ['2xx', '3xx', '4xx', '5xx'] as const;

interface ApiGatewayFilterBarProps {
  show: readonly ApiGatewayFilterKey[];
  range: RangeKey;
  onRangeChange: (next: RangeKey) => void;
  routePackId: string;
  onRoutePackChange: (id: string) => void;
  routePacks: Array<{ id: string; name?: string | null }>;
  statusKlass: StatusClassFilter;
  onStatusChange: (next: StatusClassFilter) => void;
  sourceFilter: string;
  onSourceChange: (next: string) => void;
  sourceOptions: Array<{ id: string; label: string }>;
  rateLimitOnly: boolean;
  onRateLimitOnlyChange: (next: boolean) => void;
}

export function ApiGatewayFilterBar(props: ApiGatewayFilterBarProps) {
  const { t, fmtNumber } = useI18n();
  const [open, setOpen] = useState(false);
  const id = useId();
  const text = (key: string) => t(`intakeScreens.apiIntake.filters.${key}`);
  const nameOf = (options: Array<{ value: string; label: string }>, value: string) =>
    options.find((option) => option.value === value)?.label ?? value;

  const selects: Record<
    Exclude<ApiGatewayFilterKey, 'rateLimited'>,
    {
      label: string;
      value: string;
      none: string;
      options: Array<{ value: string; label: string }>;
      onChange: (next: string) => void;
    }
  > = {
    range: {
      label: text('time'),
      value: props.range,
      none: 'all',
      options: getRangeOptions(t)
        .filter((r) => RANGES.has(r.key))
        .map((r) => ({ value: r.key, label: r.label })),
      onChange: props.onRangeChange,
    },
    status: {
      label: text('status'),
      value: props.statusKlass,
      none: '',
      options: [
        { value: '', label: text('any') },
        ...STATUS_CLASSES.map((value) => ({ value, label: text(`statusClasses.${value}`) })),
      ],
      onChange: (next) => props.onStatusChange(next as StatusClassFilter),
    },
    routePack: {
      label: text('routePack'),
      value: props.routePackId,
      none: '',
      options: [
        { value: '', label: text('any') },
        ...props.routePacks.map((pack) => ({ value: pack.id, label: pack.name || pack.id })),
      ],
      onChange: props.onRoutePackChange,
    },
    source: {
      label: text('source'),
      value: props.sourceFilter,
      none: '',
      options: [
        { value: '', label: text('any') },
        ...props.sourceOptions.map((source) => ({ value: source.id, label: source.label })),
      ],
      onChange: props.onSourceChange,
    },
  };

  if (props.show.length === 0) return null;

  const active = props.show.flatMap<{ key: ApiGatewayFilterKey; label: string; clear: () => void }>((key) => {
    if (key === 'rateLimited') {
      return props.rateLimitOnly
        ? [{ key, label: text('rateLimited'), clear: () => props.onRateLimitOnlyChange(false) }]
        : [];
    }
    const filter = selects[key];
    return filter.value === filter.none
      ? []
      : [
          {
            key,
            label: `${filter.label}: ${nameOf(filter.options, filter.value)}`,
            clear: () => filter.onChange(filter.none),
          },
        ];
  });

  return (
    <div data-testid="api-gateway-filter-bar">
      <div className="view-bar">
        <button
          type="button"
          className={`btn btn--sm ${active.length ? 'btn--secondary' : 'btn--ghost'}`}
          aria-expanded={open}
          aria-controls={`${id}-panel`}
          onClick={() => setOpen((shown) => !shown)}
        >
          {text('button')}
          {active.length ? (
            <>
              {' '}
              <bdi>{fmtNumber(active.length)}</bdi>
            </>
          ) : null}
        </button>
        {active.map((filter) => (
          <Button
            key={filter.key}
            size="sm"
            kind="ghost"
            iconName="x"
            label={<bdi>{filter.label}</bdi>}
            ariaLabel={`${text('remove')} ${filter.label}`}
            onClick={filter.clear}
          />
        ))}
        {active.length > 1 ? (
          <Button
            size="sm"
            kind="ghost"
            label={text('clearAll')}
            onClick={() => active.forEach((filter) => filter.clear())}
          />
        ) : null}
      </div>
      {open ? (
        <div
          id={`${id}-panel`}
          role="group"
          aria-label={text('button')}
          className="view-bar"
          style={{ alignItems: 'flex-end' }}
        >
          {props.show.map((key) => {
            if (key === 'rateLimited') {
              return (
                <label key={key} className="view-bar__group" style={{ minHeight: 32, marginBottom: 12 }}>
                  <input
                    type="checkbox"
                    checked={props.rateLimitOnly}
                    onChange={(event) => props.onRateLimitOnlyChange(event.target.checked)}
                  />
                  {text('rateLimited')}
                </label>
              );
            }
            const filter = selects[key];
            return (
              <label key={key} className="field" style={{ flex: '1 1 160px', minWidth: 0, maxWidth: 260 }}>
                <span className="field__label">{filter.label}</span>
                <select value={filter.value} onChange={(event) => filter.onChange(event.target.value)}>
                  {filter.options.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </select>
              </label>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}
