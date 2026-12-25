// commands.tsx — ui_command_registry catalog grouped by area, with capability
// gating and owner-module routing for real command execution.

import { useDeferredValue, useMemo, useState, type ReactNode } from 'react';
import { Chip } from '@/components/Chip';
import { Icon } from '@/components/Icon';
import { CapabilityLock } from '@/components/CapabilityLock';
import { PageHeader } from '@/components/PageHeader';
import { StateView } from '@/components/StateView';
import { useCapability, useIdentity } from '@/lib/identity';
import * as api from '@/lib/api';
import { CAP, formatCapabilityLabel } from '@/lib/capabilities';
import { fill, fillNodes, useI18n, type Translate } from '@/lib/i18n';
import { normalizeConsoleHref } from '@/lib/legacy-hash-navigation';

const FALLBACK_SECTION = 'Other';

const SECTION_KEY_BY_SLUG: Record<string, string> = {
  shipments: 'platformCommands.sections.shipments',
  route_plans: 'platformCommands.sections.routePlans',
  routes: 'platformCommands.sections.routes',
  pickups: 'platformCommands.sections.pickups',
  exceptions: 'platformCommands.sections.exceptions',
  labels: 'platformCommands.sections.labels',
  warehouse: 'platformCommands.sections.warehouse',
  platform: 'platformCommands.sections.platform',
  tasks: 'platformCommands.sections.tasks',
  mobile: 'platformCommands.sections.mobile',
  external_intake: 'platformCommands.sections.externalIntake',
  integrations: 'platformCommands.sections.integrations',
  workflows: 'platformCommands.sections.workflows',
  fleet: 'platformCommands.sections.fleet',
  network: 'platformCommands.sections.network',
  billing: 'platformCommands.sections.billing',
  catalog: 'platformCommands.sections.catalog',
  marketplace: 'platformCommands.sections.marketplace',
  other: 'platformCommands.otherSection',
};

function commandSectionLabel(section: string, t: Translate): ReactNode {
  if (!section) return t('platformCommands.otherSection');
  const slug = section.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_');
  const key = SECTION_KEY_BY_SLUG[slug];
  return key ? t(key) : <bdi>{section}</bdi>;
}

interface CommandDef {
  key: string;
  label: string;
  section: string;
  execution?: string | Record<string, unknown> | null;
  target?: string;
  capability?: string;
  route_targets?: {
    console?: { path?: string | null } | null;
  } | null;
}

function commandExecutionKind(cmd: CommandDef): string {
  const execution = cmd.execution;
  if (typeof execution === 'string' && execution.trim()) return execution.trim();
  if (execution && typeof execution === 'object') {
    return String(execution.type ?? execution.kind ?? 'automated');
  }
  return 'module';
}

function commandTarget(cmd: CommandDef): string {
  if (typeof cmd.target === 'string' && cmd.target.trim()) return cmd.target.trim();
  const execution = cmd.execution;
  if (execution && typeof execution === 'object') {
    const target = execution.rpc ?? execution.target ?? execution.function ?? execution.handler;
    return typeof target === 'string' ? target.trim() : '';
  }
  return '';
}

function commandOwnerHref(cmd: CommandDef): string | undefined {
  const consoleTarget = cmd.route_targets?.console;
  const path = typeof consoleTarget?.path === 'string' ? consoleTarget.path.trim() : '';
  return path ? normalizeConsoleHref(path) : undefined;
}

type CommandView = 'all' | 'allowed' | 'automatic';

export function CommandsModule() {
  const { t, fmtNumber } = useI18n();
  const { hasCapability } = useIdentity();
  const canRead = useCapability(CAP.AUDIT_LOG_READ);

  const cmds = useMemo<CommandDef[]>(
    () => (api.getCommandRegistry() as CommandDef[]) || [],
    []
  );

  const [search, setSearch] = useState<string>('');
  const query = useDeferredValue(search);
  const [view, setView] = useState<CommandView>('all');
  const [activeSection, setActiveSection] = useState<string | null>(null);

  const inView: Record<CommandView, (cmd: CommandDef) => boolean> = {
    all: () => true,
    allowed: (cmd) => !cmd.capability || hasCapability(cmd.capability),
    automatic: (cmd) => commandExecutionKind(cmd) !== 'module',
  };
  const views: Array<[CommandView, string]> = [
    ['all', t('common.all')],
    ['allowed', t('platformCommands.viewAllowed')],
    ['automatic', t('platformCommands.viewAutomatic')],
  ];

  const q = query.trim().toLowerCase();
  const filtered = cmds.filter((cmd) => {
    if (!inView[view](cmd)) return false;
    if (activeSection && (cmd.section || FALLBACK_SECTION) !== activeSection) return false;
    return (
      !q ||
      cmd.label.toLowerCase().includes(q) ||
      cmd.key.toLowerCase().includes(q) ||
      commandTarget(cmd).toLowerCase().includes(q)
    );
  });

  const groups = new Map<string, CommandDef[]>();
  for (const cmd of filtered) {
    const section = cmd.section || FALLBACK_SECTION;
    const group = groups.get(section);
    if (group) group.push(cmd);
    else groups.set(section, [cmd]);
  }

  const headerPills = [
    <span key="reg" className="chip chip--xs">
      {t('platformCommands.governedCatalog')}
    </span>,
  ] as ReactNode[];

  if (!canRead) {
    return (
      <div className="page">
        <PageHeader moduleKey="commands" pills={headerPills} />
        <StateView
          kind="denied"
          capability={CAP.AUDIT_LOG_READ}
          hint={t('platformCommands.permissionDenied')}
        />
      </div>
    );
  }

  return (
    <div className="page">
      <PageHeader moduleKey="commands" pills={headerPills} />

      <div className="dt-toolbar">
        {views.map(([id, label]) => (
          <button
            key={id}
            type="button"
            aria-pressed={view === id}
            className={`dt-tb-view${view === id ? '' : '-tab'}`}
            onClick={() => {
              setView(id);
              setActiveSection(null);
            }}
            data-testid={`commands-view-${id}`}
          >
            {label}
          </button>
        ))}
        <div className="dt-tb-search">
          <span>
            <Icon name="search" size={12} />
          </span>
          <input
            type="text"
            placeholder={t('platformCommands.searchPlaceholder')}
            aria-label={t('platformCommands.searchPlaceholder')}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            data-testid="commands-search"
          />
        </div>
        <div className="dt-tb-spacer" />
        <span className="dt-tb-count mono" role="status">
          <bdi>
            {fill(t('platformCommands.countOfTotal'), {
              filtered: fmtNumber(filtered.length),
              total: fmtNumber(cmds.length),
            })}
          </bdi>
        </span>
      </div>

      {filtered.length === 0 ? (
        <StateView kind="empty" hint={t('platformCommands.emptyFilterHint')} />
      ) : (
        <div style={{ overflow: 'auto', flex: 1, minHeight: 0 }}>
          {Array.from(groups, ([section, rows]) => {
            const active = activeSection === section;
            return (
              <section key={section}>
                <h2 style={{ margin: 0, position: 'sticky', top: 0, zIndex: 1, background: 'var(--paper-2)' }}>
                  <button
                    type="button"
                    className={`dt-tb-view-tab ${active ? 'is-active' : ''}`}
                    aria-pressed={active}
                    title={active ? t('platformCommands.showAllAreas') : t('platformCommands.showOnlyArea')}
                    onClick={() => setActiveSection(active ? null : section)}
                    data-testid={`commands-section-${section}`}
                    style={{ padding: '8px 16px', width: '100%', textAlign: 'start', fontWeight: 600 }}
                  >
                    {commandSectionLabel(section, t)} <span className="mono">{fmtNumber(rows.length)}</span>
                  </button>
                </h2>
                {rows.map((cmd) => (
                  <CommandCard key={cmd.key} cmd={cmd} />
                ))}
              </section>
            );
          })}
        </div>
      )}
    </div>
  );
}

function CommandCard({ cmd }: { cmd: CommandDef }) {
  const { t } = useI18n();
  const allowed = useCapability(cmd.capability);
  const ownerHref = commandOwnerHref(cmd);
  const target = commandTarget(cmd);
  const automatic = commandExecutionKind(cmd) !== 'module';
  return (
    <div
      style={{
        display: 'flex',
        flexWrap: 'wrap',
        alignItems: 'center',
        gap: '6px 12px',
        padding: '8px 16px',
        borderBottom: '1px solid var(--line)',
      }}
      data-testid={`command-card-${cmd.key}`}
    >
      <div style={{ flex: '1 1 260px', minWidth: 0 }}>
        <bdi style={{ fontWeight: 600 }}>{cmd.label}</bdi>
        <details>
          <summary style={{ cursor: 'pointer', fontSize: '11px', color: 'var(--ink-3)', minHeight: 24, lineHeight: '24px' }}>
            {t('platformCommands.details')}
          </summary>
          <div style={{ fontSize: '11px', color: 'var(--ink-2)', overflowWrap: 'anywhere' }}>
            <div>
              <bdi className="mono">{cmd.key}</bdi>
            </div>
            {cmd.capability ? (
              <div>
                {fillNodes(t('platformCommands.permission'), {
                  permission: <bdi>{formatCapabilityLabel(cmd.capability, {}, t)}</bdi>,
                })}
              </div>
            ) : null}
            {target ? (
              <>
                <div>
                  <bdi className="mono">{commandExecutionKind(cmd)}</bdi>
                </div>
                <div>{fillNodes(t('platformCommands.target'), { target: <bdi>{target}</bdi> })}</div>
              </>
            ) : null}
          </div>
        </details>
      </div>
      <Chip
        label={automatic ? t('platformCommands.automatedAction') : t('platformCommands.moduleAction')}
        kind={automatic ? 'info' : 'neutral'}
        size="xs"
      />
      {cmd.capability ? (
        allowed ? (
          <Chip label={t('platformCommands.granted')} kind="good" size="xs" />
        ) : (
          <CapabilityLock capability={cmd.capability} />
        )
      ) : (
        <Chip label={t('platformCommands.noCapability')} size="xs" />
      )}
      {ownerHref ? (
        <a
          className="btn btn--ghost btn--sm"
          href={ownerHref}
          data-testid={`command-owner-${cmd.key}`}
          style={{ textDecoration: 'none' }}
        >
          <Icon name="external" size={12} />
          <span>{t('platformCommands.openOwner')}</span>
        </a>
      ) : (
        <button
          type="button"
          className="btn btn--ghost btn--sm"
          disabled
          title={t('platformCommands.ownerRequiresSelection')}
        >
          <Icon name="external" size={12} />
          <span>{t('platformCommands.openOwner')}</span>
        </button>
      )}
    </div>
  );
}
