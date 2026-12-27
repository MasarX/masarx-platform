import { useMemo, useState } from 'react';
import { Button } from '@/components/Button';
import { Chip, type ChipKind } from '@/components/Chip';
import { DataTable, type DataTableColumn } from '@/components/DataTable';
import { KPICard, type KPITone } from '@/components/KPICard';
import { PageHeader } from '@/components/PageHeader';
import { StateView } from '@/components/StateView';
import { CAP } from '@/lib/capabilities';
import { useDrawer } from '@/hooks/useOverlay';
import { fillNodes, useI18n, type Translate } from '@/lib/i18n';
import { useCapability, useIdentity } from '@/lib/identity';
import { useResourceList } from '@/lib/queries';
import { ToolFacts, ToolTabPanel, ToolTabs } from './tool-tabs';

const PROOF_RPC = 'api.ui_list_resource_v1';
const PROOF_RPC_SHORT = 'ui_list_resource_v1';
const PROOF_VIEW = 'release_deploy_proof_governance_v1';
const PROOF_CONTRACT = 'deploy-evidence-contract.json';

const KNOWN_EVIDENCE_STATUSES = new Set([
  'configured',
  'passed',
  'active',
  'missing_evidence_contract',
  'missing',
  'blocked',
  'partial',
  'warning',
]);

interface ReleaseDeployProofRow extends Record<string, unknown> {
  id: string;
  proof_scope: string;
  surface_id: string;
  surface_label: string;
  stage: string;
  deploy_environment: string;
  stage_workflow_file: string;
  evidence_workflow_file: string | null;
  workflow_name: string;
  artifact_name: string | null;
  json_entry_suffix: string | null;
  evidence_status: string;
  evidence_required: boolean;
  proof_guard: string;
  source_paths: string[];
  doc_paths: string[];
  notes: string;
}

function statusKind(status: string): ChipKind {
  if (status === 'configured' || status === 'passed' || status === 'active') return 'good';
  if (status === 'missing_evidence_contract' || status === 'missing' || status === 'blocked') return 'danger';
  if (status === 'partial' || status === 'warning') return 'warn';
  return 'neutral';
}

function formatEvidenceStatus(raw: unknown, t: Translate) {
  const value = String(raw ?? 'missing');
  if (KNOWN_EVIDENCE_STATUSES.has(value)) {
    return t(`platformReleaseProof.status.${value}`);
  }
  return <bdi>{value}</bdi>;
}

function kpiTone(status: string): KPITone {
  if (status === 'configured') return 'good';
  if (status.includes('missing')) return 'danger';
  return 'neutral';
}

function monoBdi(raw: unknown) {
  if (raw == null || raw === '') return '—';
  return <bdi>{String(raw)}</bdi>;
}

function pathTags(paths: string[] | null | undefined) {
  if (!paths?.length) return null;
  return (
    <span style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
      {paths.map((path) => (
        <span key={path} className="chip chip--xs mono">
          <bdi>{path}</bdi>
        </span>
      ))}
    </span>
  );
}

const STAGES = new Set(['any', 'ci', 'dev', 'stg', 'prod']);

function stageLabel(raw: unknown, t: Translate) {
  const stage = String(raw ?? '');
  return STAGES.has(stage) ? t(`platformReleaseProof.stages.${stage}`) : monoBdi(raw);
}

function StatusChip({ status }: { status: unknown }) {
  const { t } = useI18n();
  return <Chip label={formatEvidenceStatus(status, t)} kind={statusKind(String(status ?? 'missing'))} size="xs" />;
}

// File names start hidden: they are in the side panel, and the Columns menu can bring them back.
function buildColumns(t: Translate, fmtNumber: (n: number) => string): Array<DataTableColumn<ReleaseDeployProofRow>> {
  const file = (key: keyof ReleaseDeployProofRow & string, label: string): DataTableColumn<ReleaseDeployProofRow> => ({
    key,
    label: t(`platformReleaseProof.columns.${label}`),
    type: 'text',
    mono: true,
    sortable: true,
    filterable: true,
    hidden: true,
    render: monoBdi,
  });
  return [
    {
      key: 'surface_label',
      label: t('platformReleaseProof.columns.surfaceLabel'),
      type: 'text',
      sortable: true,
      filterable: true,
      render: (raw) => <bdi>{String(raw ?? '—')}</bdi>,
    },
    {
      key: 'evidence_status',
      label: t('platformReleaseProof.columns.evidenceStatus'),
      type: 'select',
      sortable: true,
      filterable: true,
      render: (raw) => <StatusChip status={raw} />,
    },
    {
      key: 'stage',
      label: t('platformReleaseProof.columns.stage'),
      type: 'text',
      sortable: true,
      filterable: true,
      render: (raw) => stageLabel(raw, t),
      searchText: (row) => (STAGES.has(row.stage) ? t(`platformReleaseProof.stages.${row.stage}`) : ''),
    },
    {
      key: 'doc_paths',
      label: t('platformReleaseProof.columns.docPaths'),
      align: 'right',
      render: (raw) => fmtNumber(Array.isArray(raw) ? raw.length : 0),
    },
    file('surface_id', 'surfaceId'),
    file('deploy_environment', 'deployEnvironment'),
    file('stage_workflow_file', 'stageWorkflowFile'),
    file('artifact_name', 'artifactName'),
    file('json_entry_suffix', 'jsonEntrySuffix'),
    {
      key: 'proof_guard',
      label: t('platformReleaseProof.columns.proofGuard'),
      type: 'text',
      sortable: true,
      filterable: true,
      hidden: true,
      render: monoBdi,
    },
    {
      key: 'source_paths',
      label: t('platformReleaseProof.columns.sourcePaths'),
      hidden: true,
      render: (raw) => pathTags(raw as string[]),
    },
  ];
}

function ProofPanel({ row }: { row: ReleaseDeployProofRow }) {
  const { t } = useI18n();
  const heading = { margin: '16px 0 6px', fontSize: '13px' };
  return (
    <div data-testid="release-proof-panel">
      <ToolFacts
        rows={[
          [t('platformReleaseProof.columns.evidenceStatus'), <StatusChip key="status" status={row.evidence_status} />],
          [t('platformReleaseProof.columns.stage'), stageLabel(row.stage, t)],
          [t('platformReleaseProof.columns.deployEnvironment'), monoBdi(row.deploy_environment)],
          [t('platformReleaseProof.columns.proofGuard'), monoBdi(row.proof_guard)],
        ]}
      />
      {row.notes ? (
        <p style={{ marginTop: '8px' }}>
          <bdi>{row.notes}</bdi>
        </p>
      ) : null}
      <h3 style={heading}>{t('platformReleaseProof.panel.files')}</h3>
      <ToolFacts
        rows={[
          [t('platformReleaseProof.columns.stageWorkflowFile'), monoBdi(row.stage_workflow_file)],
          ...(row.evidence_workflow_file && row.evidence_workflow_file !== row.stage_workflow_file
            ? ([[t('platformReleaseProof.panel.evidenceWorkflow'), monoBdi(row.evidence_workflow_file)]] as Array<
                [string, ReturnType<typeof monoBdi>]
              >)
            : []),
          [t('platformReleaseProof.columns.artifactName'), monoBdi(row.artifact_name)],
          [t('platformReleaseProof.columns.jsonEntrySuffix'), monoBdi(row.json_entry_suffix)],
          [t('platformReleaseProof.columns.sourcePaths'), pathTags(row.source_paths) ?? '—'],
          [t('platformReleaseProof.columns.docPaths'), pathTags(row.doc_paths) ?? '—'],
        ]}
      />
      <h3 style={heading}>{t('platformReleaseProof.panel.source')}</h3>
      {pathTags([PROOF_RPC, PROOF_VIEW, PROOF_CONTRACT])}
    </div>
  );
}

export function ReleaseProofModule() {
  const { t, fmtNumber } = useI18n();
  const isStaff = useIdentity().isPlatformUser();
  const canRead = useCapability(CAP.SETTINGS_READ) && isStaff;
  const proofQuery = useResourceList<ReleaseDeployProofRow>(
    'release_deploy_proof_governance',
    { sort: { key: 'surface_id', dir: 'asc' }, page_size: 1000 },
    { enabled: canRead },
  );
  // `name` is what the table reads for each row's accessible label and "Copy reference".
  const rows = useMemo(
    () => (proofQuery.data?.rows ?? []).map((row) => ({ ...row, name: row.surface_label })),
    [proofQuery.data],
  );
  const [view, setView] = useState<'all' | 'gaps'>('all');
  const drawer = useDrawer();
  const gapRows = useMemo(() => rows.filter((row) => statusKind(row.evidence_status) !== 'good'), [rows]);

  const columns = useMemo(() => buildColumns(t, fmtNumber), [t, fmtNumber]);

  const kpis = useMemo(() => {
    const configured = rows.filter((row) => row.evidence_status === 'configured').length;
    const gaps = rows.filter((row) => row.evidence_status.includes('missing')).length;
    const consoleGaps = rows.filter(
      (row) => row.surface_id === 'console' && row.evidence_status !== 'configured',
    ).length;
    const docsLinked = rows.filter((row) => row.doc_paths.length > 0).length;
    return [
      {
        key: 'total',
        label: t('platformReleaseProof.kpi.total'),
        value: fmtNumber(rows.length),
        tone: 'neutral' as KPITone,
      },
      {
        key: 'configured',
        label: t('platformReleaseProof.kpi.configured'),
        value: fmtNumber(configured),
        tone: 'good' as KPITone,
      },
      {
        key: 'gaps',
        label: t('platformReleaseProof.kpi.gaps'),
        value: fmtNumber(gaps),
        tone: gaps > 0 ? ('danger' as KPITone) : ('good' as KPITone),
      },
      {
        key: 'console',
        label: t('platformReleaseProof.kpi.consoleGaps'),
        value: fmtNumber(consoleGaps),
        tone: kpiTone(consoleGaps ? 'missing' : 'configured'),
      },
      {
        key: 'docs',
        label: t('platformReleaseProof.kpi.docsLinked'),
        value: fmtNumber(docsLinked),
        tone: 'info' as KPITone,
      },
    ];
  }, [rows, t, fmtNumber]);

  if (!canRead) {
    return (
      <div className="page" data-testid="release-proof-page">
        <PageHeader
          eyebrow={t('platformReleaseProof.page.eyebrow')}
          titleAccent={t('platformReleaseProof.page.titleAccent')}
          titlePlain={t('platformReleaseProof.page.titlePlain')}
        />
        <StateView
          kind="denied"
          capability={CAP.SETTINGS_READ}
          hint={t(isStaff ? 'platformReleaseProof.page.deniedHint' : 'saasBilling.admin.staffOnly')}
        />
      </div>
    );
  }

  return (
    <div className="page" data-testid="release-proof-page">
      <PageHeader
        eyebrow={t('platformReleaseProof.page.eyebrow')}
        titleAccent={t('platformReleaseProof.page.titleAccent')}
        titlePlain={t('platformReleaseProof.page.titlePlain')}
        pills={[
          <Chip key="ro" label={t('platformReleaseProof.page.readOnly')} kind="info" size="xs" />,
        ]}
        actions={[
          <Button
            key="refresh"
            label={t('common.refresh')}
            iconName="refresh"
            kind="ghost"
            size="sm"
            onClick={() => void proofQuery.refetch()}
          />,
        ]}
      />

      {proofQuery.isLoading ? (
        <StateView kind="loading" title={t('platformReleaseProof.page.loadingTitle')} />
      ) : proofQuery.isError ? (
        <StateView
          kind="error"
          title={t('platformReleaseProof.page.errorTitle')}
          hint={
            proofQuery.error instanceof Error
              ? proofQuery.error.message
              : fillNodes(t('platformReleaseProof.page.rpcFailed'), {
                  rpc: <bdi>{PROOF_RPC_SHORT}</bdi>,
                })
          }
          onRetry={() => void proofQuery.refetch()}
        />
      ) : (
        <>
          <div className="status-grid" data-testid="release-proof-kpis">
            {kpis.map((kpi) => (
              <KPICard key={kpi.key} label={kpi.label} value={kpi.value} tone={kpi.tone} />
            ))}
          </div>

          <ToolTabs
            name="release-proof"
            ariaLabel={t('platformReleaseProof.tabs.label')}
            active={view}
            onChange={setView}
            tabs={[
              { id: 'all', label: t('common.all'), count: rows.length },
              { id: 'gaps', label: t('platformReleaseProof.tabs.gaps'), count: gapRows.length },
            ]}
          />
          <ToolTabPanel name="release-proof" active={view}>
            <DataTable
              // The first release of this screen saved every column as visible.
              viewKey="platform.release-proof.v2"
              columns={columns}
              rows={view === 'gaps' ? gapRows : rows}
              onRowClick={(row) =>
                drawer.open({ title: <bdi>{row.surface_label}</bdi>, body: <ProofPanel row={row} /> })
              }
              allowSelection={false}
              virtualize={false}
              emptyText={
                view === 'gaps' && rows.length > 0
                  ? t('platformReleaseProof.tabs.noGaps')
                  : t('platformReleaseProof.page.emptyText')
              }
              searchKeys={[
                'surface_label',
                'surface_id',
                'stage',
                'deploy_environment',
                'evidence_status',
                'stage_workflow_file',
                'artifact_name',
                'json_entry_suffix',
                'proof_guard',
                'notes',
              ]}
            />
          </ToolTabPanel>
        </>
      )}
      {drawer.node}
    </div>
  );
}
