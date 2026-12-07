// commands.tsx — ui_command_registry catalog with section/domain filter chips,
// capability gating, and owner-module routing for real command execution.

import { useMemo, useState, type ReactNode } from 'react';
import { Chip } from '@/components/Chip';
import { Icon } from '@/components/Icon';
import { CapabilityLock } from '@/components/CapabilityLock';
import { PageHeader } from '@/components/PageHeader';
import { StateView } from '@/components/StateView';
import { useCapability } from '@/lib/identity';
import * as api from '@/lib/api';
import { CAP } from '@/lib/capabilities';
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

export function CommandsModule() {
  const { t, fmtNumber } = useI18n();
  const canRead = useCapability(CAP.AUDIT_LOG_READ);

  const cmds = useMemo<CommandDef[]>(
    () => (api.getCommandRegistry() as CommandDef[]) || [],
    []
  );

  const sections = useMemo<string[]>(() => {
    const set = new Set<string>();
    cmds.forEach((c) => set.add(c.section || FALLBACK_SECTION));
    return Array.from(set);
  }, [cmds]);

  const [search, setSearch] = useState<string>('');
  const [activeSection, setActiveSection] = useState<string | null>(null);

  const filtered = useMemo(() => {
    const q = search.toLowerCase();
    return cmds.filter((c) => {
      if (activeSection && (c.section || FALLBACK_SECTION) !== activeSection) return false;
      if (!q) return true;
      return (
        c.label.toLowerCase().includes(q) ||
        c.key.toLowerCase().includes(q) ||
        (c.target?.toLowerCase().includes(q) ?? false)
      );
    });
  }, [cmds, search, activeSection]);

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
        <button
          type="button"
          className={`dt-tb-view-tab ${activeSection === null ? 'is-active' : ''}`}
          onClick={() => setActiveSection(null)}
        >
          {t('common.all')}
        </button>
        {sections.map((s) => (
          <button
            key={s}
            type="button"
            className={`dt-tb-view-tab ${activeSection === s ? 'is-active' : ''}`}
            onClick={() => setActiveSection(s)}
            data-testid={`commands-section-${s}`}
          >
            {commandSectionLabel(s, t)}
          </button>
        ))}
        <span className="dt-tb-count mono">
          {fill(t('platformCommands.countOfTotal'), {
            filtered: fmtNumber(filtered.length),
            total: fmtNumber(cmds.length),
          })}
        </span>
      </div>

      {filtered.length === 0 ? (
        <StateView kind="empty" hint={t('platformCommands.emptyFilterHint')} />
      ) : (
        <div
          style={{
            padding: '16px',
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))',
            gap: '8px',
            overflow: 'auto',
            flex: 1,
          }}
        >
          {filtered.map((c) => (
            <CommandCard key={c.key} cmd={c} />
          ))}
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
  return (
    <div
      className="card"
      style={{ display: 'flex', flexDirection: 'column', gap: '4px', textAlign: 'start' }}
      data-testid={`command-card-${cmd.key}`}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
        <bdi style={{ fontWeight: 600 }}>{cmd.label}</bdi>
        <div style={{ flex: 1 }} />
        <Chip
          label={
            commandExecutionKind(cmd) === 'module'
              ? t('platformCommands.moduleAction')
              : t('platformCommands.automatedAction')
          }
          kind="info"
          size="xs"
        />
      </div>
      <bdi className="mono" style={{ fontSize: '10.5px', color: 'var(--ink-3)', textAlign: 'start' }}>
        {cmd.key}
      </bdi>
      {target ? (
        <div
          className="mono"
          style={{ fontSize: '10.5px', color: 'var(--ink-2)', display: 'flex', gap: '6px', flexWrap: 'wrap' }}
        >
          <bdi>{commandExecutionKind(cmd)}</bdi>
          <span>{fillNodes(t('platformCommands.target'), { target: <bdi>{target}</bdi> })}</span>
        </div>
      ) : null}
      <div style={{ display: 'flex', alignItems: 'center', gap: '6px', marginTop: '6px' }}>
        {cmd.capability ? (
          allowed ? (
            <Chip label={t('platformCommands.granted')} kind="good" size="xs" />
          ) : (
            <CapabilityLock capability={cmd.capability} />
          )
        ) : (
          <Chip label={t('platformCommands.noCapability')} size="xs" />
        )}
        <Chip label={t('platformCommands.ownerWorkflow')} kind={ownerHref ? 'info' : 'warn'} size="xs" />
        <div style={{ flex: 1 }} />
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
    </div>
  );
}
