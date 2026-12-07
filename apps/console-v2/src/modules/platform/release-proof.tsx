import { useMemo } from 'react';
import { Button } from '@/components/Button';
import { Chip, type ChipKind } from '@/components/Chip';
import { DataTable, type DataTableColumn } from '@/components/DataTable';
import { KPICard, type KPITone } from '@/components/KPICard';
import { PageHeader } from '@/components/PageHeader';
import { StateView } from '@/components/StateView';
import { CAP } from '@/lib/capabilities';
import { fillNodes, useI18n, type Translate } from '@/lib/i18n';
import { useCapability } from '@/lib/identity';
import { useResourceList } from '@/lib/queries';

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

function buildColumns(t: Translate): Array<DataTableColumn<ReleaseDeployProofRow>> {
  return [
    {
      key: 'surface_label',
      label: t('platformReleaseProof.columns.surfaceLabel'),
      type: 'text',
      sortable: true,
      filterable: true,
      width: '220px',
    },
    {
      key: 'surface_id',
      label: t('platformReleaseProof.columns.surfaceId'),
      type: 'text',
      mono: true,
      sortable: true,
      filterable: true,
      render: monoBdi,
    },
    {
      key: 'stage',
      label: t('platformReleaseProof.columns.stage'),
      type: 'text',
      mono: true,
      sortable: true,
      filterable: true,
      render: monoBdi,
    },
    {
      key: 'deploy_environment',
      label: t('platformReleaseProof.columns.deployEnvironment'),
      type: 'text',
      mono: true,
      sortable: true,
      filterable: true,
      render: monoBdi,
    },
    {
      key: 'evidence_status',
      label: t('platformReleaseProof.columns.evidenceStatus'),
      type: 'select',
      sortable: true,
      filterable: true,
      render: (raw) => (
        <Chip
          label={formatEvidenceStatus(raw, t)}
          kind={statusKind(String(raw ?? 'missing'))}
          size="xs"
        />
      ),
    },
    {
      key: 'stage_workflow_file',
      label: t('platformReleaseProof.columns.stageWorkflowFile'),
      type: 'text',
      mono: true,
      sortable: true,
      filterable: true,
      render: monoBdi,
    },
    {
      key: 'artifact_name',
      label: t('platformReleaseProof.columns.artifactName'),
      type: 'text',
      mono: true,
      sortable: true,
      filterable: true,
      render: monoBdi,
    },
    {
      key: 'json_entry_suffix',
      label: t('platformReleaseProof.columns.jsonEntrySuffix'),
      type: 'text',
      mono: true,
      sortable: true,
      filterable: true,
      render: monoBdi,
    },
    {
      key: 'proof_guard',
      label: t('platformReleaseProof.columns.proofGuard'),
      type: 'text',
      sortable: true,
      filterable: true,
    },
    {
      key: 'source_paths',
      label: t('platformReleaseProof.columns.sourcePaths'),
      render: (raw) => pathTags(raw as string[]),
    },
    {
      key: 'doc_paths',
      label: t('platformReleaseProof.columns.docPaths'),
      render: (raw) => pathTags(raw as string[]),
    },
  ];
}

export function ReleaseProofModule() {
  const { t, fmtNumber } = useI18n();
  const canRead = useCapability(CAP.SETTINGS_READ);
  const proofQuery = useResourceList<ReleaseDeployProofRow>(
    'release_deploy_proof_governance',
    { sort: { key: 'surface_id', dir: 'asc' }, page_size: 1000 },
    { enabled: canRead },
  );
  const rows = proofQuery.data?.rows ?? [];

  const columns = useMemo(() => buildColumns(t), [t]);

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
          hint={t('platformReleaseProof.page.deniedHint')}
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
          <span key="rpc" className="chip chip--xs mono">
            <bdi>{PROOF_RPC}</bdi>
          </span>,
          <span key="view" className="chip chip--xs mono">
            <bdi>{PROOF_VIEW}</bdi>
          </span>,
          <span key="contract" className="chip chip--xs mono">
            <bdi>{PROOF_CONTRACT}</bdi>
          </span>,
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
        />
      ) : (
        <>
          <div className="status-grid" data-testid="release-proof-kpis">
            {kpis.map((kpi) => (
              <KPICard key={kpi.key} label={kpi.label} value={kpi.value} tone={kpi.tone} />
            ))}
          </div>

          <DataTable
            viewKey="platform.release-proof"
            columns={columns}
            rows={rows}
            allowSelection={false}
            virtualize={false}
            emptyText={t('platformReleaseProof.page.emptyText')}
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
        </>
      )}
    </div>
  );
}
