// CustomerMigrationResults.tsx: what a check found, what a move created, and the past moves.
import { useMemo } from 'react';
import { Chip } from '@/components/Chip';
import { DataTable, type DataTableColumn } from '@/components/DataTable';
import { KPICard } from '@/components/KPICard';
import { KvGrid } from '@/components/KvGrid';
import { StateView } from '@/components/StateView';
import { humanizeToken } from '@/lib/display-text';
import { fill, useI18n } from '@/lib/i18n';
import {
  checkPassed,
  countOf,
  migrationTone,
  readProblems,
  type MigrationRequest,
  type MigrationResult,
  type RuleRow,
} from './_customer-migration';

const K = 'integrationsCustomerMigration.guided';

/** Plain words for the codes the server returns. An unknown code is spelled out, not hidden. */
export function useMigrationWords() {
  const { t } = useI18n();
  return useMemo(() => {
    const word = (family: string, value: string | null | undefined) =>
      value ? t(`${K}.${family}.${value}`, humanizeToken(value)) : '';
    return {
      status: (value: string | null | undefined) => word('statusWord', value),
      mode: (value: string | null | undefined) => word('modeWord', value),
      field: (value: string | null | undefined) => word('fieldWord', value),
      problem: (value: string | null | undefined) =>
        value ? word('problemWord', value) : t(`${K}.problemUnknown`),
    };
  }, [t]);
}

export function RulesTable({ rows }: { rows: RuleRow[] }) {
  const { t } = useI18n();
  const words = useMigrationWords();
  const columns: DataTableColumn<RuleRow & Record<string, unknown>>[] = [
    {
      key: 'group',
      label: t(`${K}.goesTo`),
      searchText: (row) => words.field(row.group),
      render: (_value, row) => words.field(row.group),
    },
    {
      key: 'field',
      label: t(`${K}.fieldInMasarx`),
      searchText: (row) => words.field(row.field),
      render: (_value, row) => words.field(row.field),
    },
    {
      key: 'path',
      label: t(`${K}.fieldInTheirData`),
      render: (_value, row) => <bdi className="mono">{row.path}</bdi>,
    },
    {
      key: 'required',
      label: t(`${K}.needed`),
      render: (_value, row) =>
        row.required ? <Chip kind="info" label={t(`${K}.required`)} /> : t(`${K}.optional`),
    },
  ];
  return (
    <DataTable
      rows={rows as Array<RuleRow & Record<string, unknown>>}
      columns={columns}
      viewKey="customer-migration-rules"
      entityKind={t(`${K}.fieldKind`)}
      emptyText={t(`${K}.rulesNotReadable`)}
    />
  );
}

/** Server references for support. They hold ids and codes, never submitted data. */
function ResultReferences({ result, jobText }: { result: MigrationResult; jobText: string | null }) {
  const { t, fmtNumber } = useI18n();
  const none = t('integrationsCustomerMigration.customerMigrationModule.none');
  const code = (value: string | null | undefined) => (value ? <bdi className="mono">{value}</bdi> : none);
  return (
    <details style={{ marginTop: 12 }}>
      <summary>{t(`${K}.references`)}</summary>
      <KvGrid
        rows={[
          { key: 'job', label: t(`${K}.importJob`), value: code(result.import_job_id) },
          { key: 'rows', label: t(`${K}.jobRows`), value: jobText ?? none },
          { key: 'version', label: t(`${K}.pluginVersion`), value: code(result.plugin_version_id) },
          { key: 'binding', label: t(`${K}.pluginBinding`), value: code(result.plugin_binding_id) },
          { key: 'workflow', label: t(`${K}.workflow`), value: code(result.workflow_run_id) },
          { key: 'decision', label: t(`${K}.decision`), value: code(result.decision_log_id) },
          {
            key: 'events',
            label: t(`${K}.events`),
            value: fmtNumber(result.domain_event_ids?.length ?? 0),
          },
          { key: 'error', label: t(`${K}.errorCode`), value: code(result.error?.code) },
        ]}
      />
    </details>
  );
}

function ProblemsTable({ result }: { result: MigrationResult }) {
  const { t, fmtNumber } = useI18n();
  const words = useMigrationWords();
  const problems = readProblems(result);
  if (problems.length === 0) {
    return (
      <p role="alert">
        {result.error?.code
          ? words.problem(result.error.code)
          : t('integrationsCustomerMigration.customerMigrationModule.migrationFailed')}
      </p>
    );
  }
  const rows = problems.map((problem, index) => ({ id: String(index), ...problem }));
  const columns: DataTableColumn<(typeof rows)[number]>[] = [
    {
      key: 'row',
      label: t(`${K}.row`),
      render: (_value, row) =>
        row.row == null ? t(`${K}.wholeFile`) : <bdi className="mono">{fmtNumber(row.row)}</bdi>,
    },
    {
      key: 'field',
      label: t(`${K}.field`),
      searchText: (row) => words.field(row.field),
      render: (_value, row) => words.field(row.field) || t(`${K}.wholeFile`),
    },
    {
      key: 'code',
      label: t(`${K}.problem`),
      searchText: (row) => words.problem(row.code),
      render: (_value, row) => words.problem(row.code),
    },
  ];
  return (
    <DataTable
      rows={rows}
      columns={columns}
      viewKey="customer-migration-problems"
      entityKind={t(`${K}.problem`)}
      getRowClass={() => 'is-risk'}
    />
  );
}

export function CheckResult({ result, jobText }: { result: MigrationResult; jobText: string | null }) {
  const { t, tCount, fmtNumber } = useI18n();
  const passed = checkPassed(result);
  const hidden = countOf(result.redaction_summary, 'secret_fields_redacted');
  const problems = countOf(result.validation_summary, 'errors');
  return (
    <div data-testid="migration-check-result" style={{ marginTop: 16 }}>
      <p role="status" style={{ margin: '0 0 8px' }}>
        <Chip
          kind={passed ? 'good' : 'danger'}
          label={passed ? t(`${K}.checkPassed`) : t(`${K}.checkFailed`)}
        />
      </p>
      <div className="kpi-strip">
        <KPICard label={t(`${K}.clients`)} value={fmtNumber(countOf(result.validation_summary, 'clients'))} />
        <KPICard
          label={t(`${K}.recipients`)}
          value={fmtNumber(countOf(result.validation_summary, 'recipients', 'customers'))}
        />
        <KPICard label={t(`${K}.problems`)} value={fmtNumber(problems)} />
      </div>
      <p className="state__hint">
        {hidden ? tCount(`${K}.hiddenFields`, hidden) : t(`${K}.noHiddenFields`)}
        {result.redaction_summary?.payload_sample === 'not_stored' ? ` ${t(`${K}.dataNotStored`)}` : null}
      </p>
      {passed ? null : <ProblemsTable result={result} />}
      <ResultReferences result={result} jobText={jobText} />
    </div>
  );
}

export function CreatedResult({
  result,
  clientName,
  recipientNames,
  jobText,
}: {
  result: MigrationResult;
  clientName: string | null;
  recipientNames: string[];
  jobText: string | null;
}) {
  const { t, fmtNumber, fmtList } = useI18n();
  const notCreated = t('integrationsCustomerMigration.customerMigrationModule.notCreated');
  const failed = !checkPassed(result);
  const shown = recipientNames.slice(0, 20);
  return (
    <div data-testid="migration-created-result" style={{ marginTop: 16 }}>
      <p role="status" style={{ margin: '0 0 8px' }}>
        <Chip kind={failed ? 'danger' : 'good'} label={failed ? t(`${K}.createFailed`) : t(`${K}.created`)} />
      </p>
      {failed ? <ProblemsTable result={result} /> : null}
      <KvGrid
        rows={[
          {
            key: 'client',
            label: t(`${K}.client`),
            value: clientName ? <bdi>{clientName}</bdi> : notCreated,
          },
          {
            key: 'count',
            label: t(`${K}.recipients`),
            value: fmtNumber(countOf(result.result_summary, 'imported_recipients')),
          },
          {
            key: 'names',
            label: t(`${K}.recipientNames`),
            value: shown.length ? (
              <span>
                <bdi>{fmtList(shown)}</bdi>
                {recipientNames.length > shown.length
                  ? ` ${fill(t(`${K}.andMore`), { count: fmtNumber(recipientNames.length - shown.length) })}`
                  : null}
              </span>
            ) : (
              notCreated
            ),
          },
          {
            key: 'reuse',
            label: t(`${K}.sameBatch`),
            value: result.idempotency_reused ? t(`${K}.sameBatchReused`) : t(`${K}.sameBatchNew`),
          },
        ]}
      />
      <ResultReferences result={result} jobText={jobText} />
    </div>
  );
}

export function PastMoves({
  rows,
  clientNameById,
  loading,
  failed,
  onRetry,
}: {
  rows: MigrationRequest[];
  clientNameById: Map<string, string>;
  loading: boolean;
  failed: boolean;
  onRetry: () => void;
}) {
  const { t, tCount, fmtNumber, fmtDateTime } = useI18n();
  const words = useMigrationWords();
  const columns = useMemo<DataTableColumn<MigrationRequest>[]>(() => {
    const clientOf = (row: MigrationRequest) =>
      row.imported_client_name ||
      (row.imported_client_id ? clientNameById.get(row.imported_client_id) : null) ||
      t(`${K}.noClientYet`);
    const count = (row: MigrationRequest, ...keys: string[]) => (
      <bdi className="mono">{fmtNumber(countOf(row.validation_summary, ...keys))}</bdi>
    );
    return [
      {
        key: 'external_batch_id',
        label: t(`${K}.batch`),
        render: (_value, row) => <bdi className="mono">{row.external_batch_id}</bdi>,
      },
      {
        key: 'updated_at',
        label: t('integrationsCustomerMigration.customerMigrationModule.updated'),
        render: (_value, row) =>
          row.updated_at ? <bdi>{fmtDateTime(row.updated_at)}</bdi> : t(`${K}.noTime`),
      },
      {
        key: 'imported_client_name',
        label: t(`${K}.client`),
        searchText: clientOf,
        render: (_value, row) => <bdi>{clientOf(row)}</bdi>,
      },
      {
        key: 'mode',
        label: t(`${K}.kind`),
        searchText: (row) => words.mode(row.mode),
        render: (_value, row) => words.mode(row.mode),
      },
      {
        key: 'status',
        label: t('integrationsCustomerMigration.customerMigrationModule.status'),
        searchText: (row) => words.status(row.status),
        render: (_value, row) => <Chip kind={migrationTone(row.status)} label={words.status(row.status)} />,
      },
      { key: 'clients', label: t(`${K}.clients`), render: (_value, row) => count(row, 'clients') },
      {
        key: 'recipients',
        label: t(`${K}.recipients`),
        render: (_value, row) => count(row, 'recipients', 'customers'),
      },
      { key: 'errors', label: t(`${K}.problems`), render: (_value, row) => count(row, 'errors') },
      {
        key: 'redaction',
        label: t('integrationsCustomerMigration.customerMigrationModule.redaction'),
        render: (_value, row) => {
          const hidden = countOf(row.redaction_summary, 'secret_fields_redacted');
          return hidden ? tCount(`${K}.hiddenFields`, hidden) : t(`${K}.noHiddenFields`);
        },
      },
      {
        key: 'request_key',
        label: t('integrationsCustomerMigration.customerMigrationModule.request'),
        hidden: true,
      },
      {
        key: 'workflow_run_id',
        label: t('integrationsCustomerMigration.customerMigrationModule.workflowRun'),
        hidden: true,
      },
      {
        key: 'decision_log_id',
        label: t('integrationsCustomerMigration.customerMigrationModule.decision'),
        hidden: true,
      },
    ];
  }, [clientNameById, fmtDateTime, fmtNumber, t, tCount, words]);

  if (failed) return <StateView kind="error" onRetry={onRetry} />;
  if (loading) return <StateView kind="loading" />;
  return (
    <DataTable
      rows={rows}
      columns={columns}
      viewKey="customer-migration-import-jobs"
      entityKind={t(`${K}.moveKind`)}
      emptyText={t(`${K}.noPastMoves`)}
    />
  );
}
