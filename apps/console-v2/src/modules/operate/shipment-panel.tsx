// Shipment side panel pieces: the compact overview and the section tabs.
// The most used sections sit on one line; the rest open from More.
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import * as Tabs from '@radix-ui/react-tabs';
import { Chip } from '@/components/Chip';
import { Icon } from '@/components/Icon';
import { KvGrid, type KvGridProps, type KvRow } from '@/components/KvGrid';
import { lookupRow } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { useResourceList } from '@/lib/queries';
import './shipment-panel.css';

const PHONE_QUERY = '(max-width: 720px)';

export interface ShipmentSection {
  id: string;
  label: string;
  count?: number;
  /** Kept under More until it is opened. */
  more?: boolean;
  render: () => ReactNode;
}

interface ShipmentSectionsProps {
  sections: ShipmentSection[];
  initialSection: string;
  overview: (openSection: (id: string) => void) => ReactNode;
}

function SectionTab({ section, active }: { section: ShipmentSection; active: boolean }) {
  return (
    <Tabs.Trigger value={section.id} className={`rail-tab${active ? ' is-active' : ''}`}>
      <span>{section.label}</span>
      {section.count != null ? <span className="rail-tab__count mono">{String(section.count)}</span> : null}
    </Tabs.Trigger>
  );
}

export function ShipmentSections({ sections, initialSection, overview }: ShipmentSectionsProps) {
  const { t, dir } = useI18n();
  const first = sections[0]?.id ?? '';
  const [active, setActive] = useState(() =>
    sections.some((section) => section.id === initialSection) ? initialSection : first,
  );
  const [moreOpen, setMoreOpen] = useState(false);
  const moreId = useId();
  const moreRef = useRef<HTMLDivElement>(null);
  const moreButtonRef = useRef<HTMLButtonElement>(null);
  const lineRef = useRef<HTMLDivElement>(null);
  const focusActive = useRef(false);

  // An open section from More joins the line, so the current section is always visible there.
  const line = sections.filter((section) => !section.more || section.id === active);
  const rest = sections.filter((section) => section.more && section.id !== active);
  const current = sections.find((section) => section.id === active);

  useEffect(() => {
    const tab = lineRef.current?.querySelector<HTMLElement>('[aria-selected="true"]');
    tab?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    if (focusActive.current) tab?.focus({ preventScroll: true });
    focusActive.current = false;
  }, [active]);

  useEffect(() => {
    if (!moreOpen) return undefined;
    moreRef.current?.querySelector<HTMLElement>('[role="tab"]')?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      // Caught on window so Escape closes this list first, not the drawer around it.
      event.preventDefault();
      event.stopPropagation();
      setMoreOpen(false);
      moreButtonRef.current?.focus();
    };
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!moreRef.current?.contains(target) && !moreButtonRef.current?.contains(target)) setMoreOpen(false);
    };
    window.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('pointerdown', onPointerDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      document.removeEventListener('pointerdown', onPointerDown);
    };
  }, [moreOpen]);

  function open(id: string) {
    focusActive.current = moreOpen;
    setMoreOpen(false);
    setActive(id);
  }

  return (
    <div className="rail shipment-panel">
      {overview(open)}
      <Tabs.Root dir={dir} value={active} onValueChange={open} activationMode="manual">
        <div className="shipment-panel__tabs">
          <Tabs.List ref={lineRef} className="rail-tabs" aria-label={t('shipments.drawer.sections')} loop>
            {line.map((section) => (
              <SectionTab key={section.id} section={section} active={section.id === active} />
            ))}
          </Tabs.List>
          <button
            ref={moreButtonRef}
            type="button"
            className="shipment-panel__more-button"
            aria-expanded={moreOpen}
            aria-controls={moreId}
            onClick={() => setMoreOpen((value) => !value)}
          >
            {t('shipments.drawer.more')}
            <Icon name="down" size={12} />
          </button>
          <div
            ref={moreRef}
            id={moreId}
            hidden={!moreOpen}
            className="shipment-panel__more"
            onKeyDown={(event) => {
              const step = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0;
              if (!step) return;
              event.preventDefault();
              const tabs = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('[role="tab"]'));
              const from = tabs.indexOf(event.target as HTMLElement);
              tabs[(from + step + tabs.length) % tabs.length]?.focus();
            }}
            onBlur={(event) => {
              const next = event.relatedTarget as Node | null;
              if (next && !event.currentTarget.contains(next) && next !== moreButtonRef.current)
                setMoreOpen(false);
            }}
          >
            <Tabs.List aria-label={t('shipments.drawer.moreSections')} aria-orientation="vertical" loop>
              {rest.map((section) => (
                <SectionTab key={section.id} section={section} active={false} />
              ))}
            </Tabs.List>
          </div>
        </div>
        {current ? (
          <Tabs.Content key={current.id} value={current.id} className="rail-body">
            {current.render()}
          </Tabs.Content>
        ) : null}
      </Tabs.Root>
    </div>
  );
}

interface TaskRow extends Record<string, unknown> {
  id: string;
  status?: string | null;
  task_type?: string | null;
  sla_due_at?: string | null;
}

/** The first open task on the shipment, which is the next thing someone has to do. */
function NextStep({ shipmentId, onOpenTasks }: { shipmentId: string; onOpenTasks: () => void }) {
  const { t, fmtDateTime } = useI18n();
  // Same read as the Tasks section, so opening it costs nothing more.
  const tasks = useResourceList<TaskRow>('tasks', {
    filter: { shipment_id: shipmentId },
    sort: { key: 'sla_due_at', dir: 'asc' },
    page_size: 100,
  });
  const next = tasks.data?.rows.find((row) => {
    const status = lookupRow('task_status', row.status ?? '') as {
      metadata?: { is_terminal?: boolean };
    } | null;
    return status != null && status.metadata?.is_terminal !== true;
  });
  if (!next) return null;
  const label = (lookupRow('task_type', next.task_type ?? '') as { label?: string } | null)?.label;
  return (
    <button type="button" className="shipment-panel__next" onClick={onOpenTasks}>
      <Icon name="bolt" size={14} />
      <span>
        <strong>{t('shipments.drawer.nextStep')}</strong> {label ?? t('shipments.tasks.openTask')}
        {next.sla_due_at ? (
          <span className="shipment-panel__next-due">
            {t('shipments.drawer.dueBy')} <bdi>{fmtDateTime(next.sla_due_at)}</bdi>
          </span>
        ) : null}
      </span>
    </button>
  );
}

interface ShipmentOverviewProps {
  shipmentId: string;
  facts: KvRow[];
  details: KvRow[];
  atRisk: boolean;
  openTaskCount: number;
  onEdit?: KvGridProps['onEdit'];
  onOpenTasks: () => void;
  /** Set only when the shipment has no recipient. */
  onOpenMissingRecipient?: () => void;
  /** Fields edited in place, under the details. */
  fields?: ReactNode;
}

export function ShipmentOverview({
  shipmentId,
  facts,
  details,
  atRisk,
  openTaskCount,
  onEdit,
  onOpenTasks,
  onOpenMissingRecipient,
  fields,
}: ShipmentOverviewProps) {
  const { t } = useI18n();
  const [detailsOpen, setDetailsOpen] = useState(() => !(window.matchMedia?.(PHONE_QUERY).matches ?? false));
  return (
    <section className="shipment-panel__overview" aria-label={t('shipments.drawer.shipment')}>
      <KvGrid rows={facts} onEdit={onEdit} className="shipment-panel__facts" />
      {atRisk || openTaskCount > 0 || onOpenMissingRecipient ? (
        <div className="shipment-panel__attention">
          {onOpenMissingRecipient ? (
            <button type="button" className="shipment-panel__next" onClick={onOpenMissingRecipient}>
              <Icon name="alert" size={14} />
              <span>
                <strong>{t('shipments.recipient.noRecipientOnThisShipment')}</strong>{' '}
                {t('shipments.recipient.missingRecipientEffect')}
              </span>
            </button>
          ) : null}
          {atRisk ? <Chip kind="warn" label={t('shipments.drawer.atRisk')} /> : null}
          {openTaskCount > 0 ? <NextStep shipmentId={shipmentId} onOpenTasks={onOpenTasks} /> : null}
        </div>
      ) : null}
      <details
        className="shipment-panel__details"
        open={detailsOpen}
        onToggle={(event) => setDetailsOpen(event.currentTarget.open)}
      >
        <summary>{t('shipments.drawer.details')}</summary>
        <KvGrid rows={details} onEdit={onEdit} className="shipment-panel__refs" />
        {fields}
      </details>
    </section>
  );
}

/** Service type is a plain word, not a status, so it takes no colour. */
export function ServiceTypeText({ value }: { value: unknown }) {
  const token = String(value ?? '').trim();
  if (!token) return <>—</>;
  const label = (lookupRow('service_type', token) as { label?: string } | null)?.label;
  return <span className="shipment-service">{label ?? token.replace(/[._-]+/g, ' ')}</span>;
}
