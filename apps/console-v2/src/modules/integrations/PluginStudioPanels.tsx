// PluginStudioPanels.tsx: the result panels of the plugin studio steps. They show field paths,
// plain reasons and counts. Sample values, URLs, headers and raw codes stay out.
import { Chip } from '@/components/Chip';
import { DataTable, type DataTableColumn } from '@/components/DataTable';
import { StateView } from '@/components/StateView';
import type { PluginStudioReview } from '@/lib/api';
import { humanizeToken } from '@/lib/display-text';
import { fill, useI18n } from '@/lib/i18n';
import { redactIntegrationSecretText } from './secret-redaction';

const M = 'integrationsPluginStudio.pluginStudioModule';
const K = 'integrationsPluginStudio.guided';

interface FieldRow extends Record<string, unknown> {
  id: string;
  source: string;
  target: string;
}

const text = (value: unknown) => (typeof value === 'string' ? value.trim() : '');

/** Reads the matched fields from both shapes the service returns: a rule list or a field map. */
function readMatches(suggestion: Record<string, unknown> | null): FieldRow[] {
  if (Array.isArray(suggestion?.fields)) {
    return suggestion.fields
      .filter((rule): rule is Record<string, unknown> => Boolean(rule) && typeof rule === 'object')
      .map((rule, index) => ({
        id: String(index),
        source: text(rule.source_path) || text(rule.source_column),
        target: text(rule.target_field),
      }));
  }
  const map = suggestion?.field_mappings;
  if (!map || typeof map !== 'object' || Array.isArray(map)) return [];
  return Object.entries(map).map(([target, raw]) => ({
    id: target,
    source: text(Array.isArray(raw) ? raw[0] : raw),
    target,
  }));
}

export function MatchedFields({
  suggestion,
  outbound,
}: {
  suggestion: Record<string, unknown> | null;
  outbound: Array<Record<string, unknown>>;
}) {
  const { t, fmtNumber } = useI18n();
  const rows = readMatches(suggestion);
  const ready = rows.filter((row) => row.source && row.target).length;
  const columns: DataTableColumn<FieldRow>[] = [
    {
      key: 'source',
      label: t(`${K}.inTheirData`),
      render: (_value, row) =>
        row.source ? (
          <bdi className="mono">{redactIntegrationSecretText(row.source)}</bdi>
        ) : (
          t(`${K}.notFound`)
        ),
    },
    {
      key: 'target',
      label: t(`${K}.inMasarx`),
      render: (_value, row) => (row.target ? <bdi>{humanizeToken(row.target)}</bdi> : t(`${K}.notChosen`)),
    },
    {
      key: 'id',
      label: t(`${K}.status`),
      sortable: false,
      render: (_value, row) =>
        row.source && row.target ? (
          <Chip kind="good" size="xs" label={t(`${K}.matched`)} />
        ) : (
          <Chip kind="warn" size="xs" label={t(`${K}.notMatched`)} />
        ),
    },
  ];
  return (
    <section aria-label={t(`${M}.mappingSuggestion`)} data-testid="plugin-studio-mapping">
      {!suggestion ? (
        <StateView kind="empty" title={t(`${M}.noMappingYet`)} hint={t(`${K}.findAgainHint`)} />
      ) : rows.length === 0 ? (
        <StateView kind="empty" title={t(`${M}.mappingSuggestionPrepared`)} hint={t(`${K}.noFieldsFound`)} />
      ) : (
        <>
          <p style={{ margin: '0 0 8px' }}>
            {fill(t(`${K}.matchedCount`), {
              ready: fmtNumber(ready),
              total: fmtNumber(rows.length),
            })}
          </p>
          <DataTable
            rows={rows}
            columns={columns}
            viewKey="plugin-studio-matches"
            entityKind={t(`${K}.fieldKind`)}
            getRowClass={(row) => (row.source && row.target ? '' : 'is-risk')}
          />
        </>
      )}
      {outbound.length > 0 ? (
        <>
          <div className="eyebrow" style={{ marginTop: 12 }}>
            {fill(t(`${M}.outboundOperations`), { length: fmtNumber(outbound.length) })}
          </div>
          <p className="state__hint" style={{ marginTop: 4 }}>
            {t(`${M}.outboundOperationSuggestionsAre`)}
          </p>
        </>
      ) : null}
    </section>
  );
}

export function ReviewItems({
  review,
  saveModeText,
}: {
  review: PluginStudioReview;
  saveModeText: string | null;
}) {
  const { t, tCount } = useI18n();
  const summary = review.review_summary;
  return (
    <>
      <div role="status" style={{ display: 'flex', gap: 8, flexWrap: 'wrap', padding: '4px 0' }}>
        <Chip
          label={fill(t(`${M}.blocking`), { blocking_count: String(summary.blocking_count) })}
          kind={summary.blocking_count > 0 ? 'danger' : 'good'}
          size="xs"
        />
        <Chip
          label={fill(t(`${M}.warning`), { warning_count: String(summary.warning_count) })}
          kind={summary.warning_count > 0 ? 'warn' : 'neutral'}
          size="xs"
        />
        <Chip
          label={tCount(`${M}.coercionCount`, summary.coercion_count)}
          kind={summary.coercion_count > 0 ? 'info' : 'neutral'}
          size="xs"
        />
        {saveModeText ? (
          <Chip
            label={fill(t(`${M}.saveMode`), { recommendedSaveMode: saveModeText })}
            kind="info"
            size="xs"
          />
        ) : (
          <Chip label={t(`${M}.noSaveMode`)} kind="danger" size="xs" />
        )}
      </div>
      {review.diagnostics.length > 0 ? (
        <>
          <h3 style={{ margin: '8px 0 4px', fontSize: 14 }}>{t(`${M}.reviewItemsFound`)}</h3>
          <ul style={{ margin: 0, padding: 0, listStyle: 'none', display: 'grid', gap: 8 }}>
            {review.diagnostics.map((item, index) => (
              <li key={index} style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'baseline' }}>
                <Chip
                  size="xs"
                  kind={item.blocking ? 'danger' : 'warn'}
                  label={item.blocking ? t(`${K}.mustFix`) : t(`${K}.pleaseCheck`)}
                />
                <span>{t(`${K}.reason.${item.code}`, t(`${K}.reasonUnknown`))}</span>
                {item.fieldPath ? (
                  <bdi className="mono">{redactIntegrationSecretText(item.fieldPath)}</bdi>
                ) : null}
              </li>
            ))}
          </ul>
        </>
      ) : (
        <p className="state__hint">{t(`${M}.noReviewItemsPreview`)}</p>
      )}
    </>
  );
}
