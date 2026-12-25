// tracking-map-list.tsx: the list beside the map and the status legend.
import { useState } from 'react';
import { Button } from '@/components/Button';
import { Chip } from '@/components/Chip';
import { fill, useI18n } from '@/lib/i18n';
import { serviceLabel } from './recovery-labels';
import {
  STATUS_GROUP_CHIP,
  STATUS_GROUPS,
  StatusMark,
  statusLabel,
  type StatusGroup,
} from './tracking-map-status';
import type { TrackedShipment } from './tracking-map-data';

/** Rows are added in steps so a wide view with hundreds of shipments stays quick. */
const ROW_STEP = 50;
const DUE_FIELDS: Intl.DateTimeFormatOptions = {
  month: 'short',
  day: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
};

type T = (path: string) => string;

function placeOf(item: TrackedShipment): string {
  return [item.district, item.city].filter(Boolean).join(', ') || '-';
}

function serviceOf(item: TrackedShipment, t: T): string {
  return serviceLabel(item.row.service_type, t('trackingMap.serviceNotSet'), t);
}

export function placeLabel(item: TrackedShipment, t: T): string {
  return `${placeOf(item)} - ${serviceOf(item, t)}`;
}

export function urgencyOrder(a: TrackedShipment, b: TrackedShipment): number {
  return (
    STATUS_GROUPS.indexOf(a.group) - STATUS_GROUPS.indexOf(b.group) ||
    (a.row.promised_delivery_date ?? '9').localeCompare(b.row.promised_delivery_date ?? '9') ||
    a.tracking.localeCompare(b.tracking)
  );
}

export function StatusLegend({
  counts,
  hidden,
  onToggle,
}: {
  counts: Map<StatusGroup, number>;
  hidden: ReadonlySet<StatusGroup>;
  onToggle: (group: StatusGroup) => void;
}) {
  const { t, fmtNumber } = useI18n();
  return (
    <fieldset className="tracking-map-legend">
      <legend className="sr-only">{t('trackingMap.status.legend')}</legend>
      {STATUS_GROUPS.filter((group) => counts.has(group)).map((group) => (
        <label key={group} className="tracking-map-legend__item">
          <input type="checkbox" checked={!hidden.has(group)} onChange={() => onToggle(group)} />
          <StatusMark group={group} />
          <span>{t(`trackingMap.status.${group}`)}</span>
          <span className="tracking-map-legend__count">{fmtNumber(counts.get(group) ?? 0)}</span>
        </label>
      ))}
    </fieldset>
  );
}

export function ShipmentList({
  items,
  selectedId,
  onOpen,
  emptyLabel,
}: {
  items: TrackedShipment[];
  selectedId: string | null;
  onOpen: (item: TrackedShipment) => void;
  emptyLabel: string;
}) {
  const { t, fmtNumber, fmtDateTime } = useI18n();
  const [limit, setLimit] = useState(ROW_STEP);
  if (items.length === 0) return <p className="tracking-map-list__empty">{emptyLabel}</p>;
  const next = Math.min(ROW_STEP, items.length - limit);
  return (
    <>
      <ul className="tracking-map-list">
        {items.slice(0, limit).map((item) => (
          <li key={item.id}>
            <button
              type="button"
              className="tracking-map-row"
              aria-current={item.id === selectedId || undefined}
              onClick={() => onOpen(item)}
            >
              <span className="tracking-map-row__name">
                <bdi className={item.recipient ? undefined : 'mono'}>{item.recipient ?? item.tracking}</bdi>
              </span>{' '}
              <span className="tracking-map-row__status">
                <Chip size="xs" kind={STATUS_GROUP_CHIP[item.group]} label={statusLabel(item.row.status)} />
              </span>{' '}
              {item.recipient ? <bdi className="tracking-map-row__detail mono">{item.tracking}</bdi> : null}{' '}
              {item.row.promised_delivery_date ? (
                <time className="tracking-map-row__due" dateTime={item.row.promised_delivery_date}>
                  {fill(t('trackingMap.due'), {
                    time: fmtDateTime(item.row.promised_delivery_date, DUE_FIELDS),
                  })}
                </time>
              ) : null}{' '}
              <span className="tracking-map-sidebar__detail">
                <bdi>{placeOf(item)}</bdi> - {serviceOf(item, t)}
              </span>
            </button>
          </li>
        ))}
      </ul>
      {next > 0 ? (
        <div className="tracking-map-list__more">
          <Button
            label={fill(t('trackingMap.showMore'), { count: fmtNumber(next) })}
            onClick={() => setLimit((current) => current + ROW_STEP)}
          />
        </div>
      ) : null}
    </>
  );
}
