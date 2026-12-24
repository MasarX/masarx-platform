// MappingDrawerParts.tsx: the parts of the mapping drawer that only read a row.
import { Chip } from '@/components/Chip';
import { KvGrid } from '@/components/KvGrid';
import { StateView } from '@/components/StateView';
import { humanizeToken } from '@/lib/display-text';
import { useI18n } from '@/lib/i18n';
import { prettyOperatorJson, redactSensitiveText } from '@/lib/operator-redaction';
import { readFieldMatches } from './_field-matches';

const M = 'integrationsMapping.mappingModule';
const K = 'integrationsMapping.drawer';

/** Says who a change reaches, before the reader opens any editor. */
export function MappingReach({ sourceCount }: { sourceCount: number | null }) {
  const { t, tCount } = useI18n();
  return (
    <p role="note" style={{ margin: '0 0 12px' }}>
      {sourceCount == null ? (
        <Chip kind="warn" label={t(`${K}.reachUnknown`)} />
      ) : sourceCount > 0 ? (
        <Chip kind="info" label={tCount(`${K}.reach`, sourceCount)} />
      ) : (
        <Chip kind="neutral" label={t(`${K}.reachNone`)} />
      )}
    </p>
  );
}

export function MappingFields({ body }: { body: Record<string, unknown> | null | undefined }) {
  const { t } = useI18n();
  const matches = readFieldMatches(body);
  return (
    <>
      {matches.length > 0 ? (
        <>
          <div className="eyebrow">{t(`${K}.fieldPairs`)}</div>
          <KvGrid
            rows={matches.map((match) => ({
              key: match.id,
              label: match.target ? humanizeToken(match.target) : t(`${K}.noField`),
              value: match.source ? (
                <bdi className="mono">{redactSensitiveText(match.source)}</bdi>
              ) : (
                t(`${K}.noSource`)
              ),
            }))}
          />
        </>
      ) : null}
      <div className="eyebrow" style={{ marginTop: 12 }}>
        {t(`${M}.mappingBody`)}
      </div>
      {body && Object.keys(body).length > 0 ? (
        <pre
          className="wf-code-block"
          dir="ltr"
          tabIndex={0}
          aria-label={t(`${K}.savedMapping`)}
          style={{ margin: 0 }}
        >
          {prettyOperatorJson(body)}
        </pre>
      ) : (
        <StateView kind="empty" hint={t(`${M}.mappingConfigNotYet`)} />
      )}
    </>
  );
}

export function MappingSample({ input, output }: { input: unknown; output: unknown }) {
  const { t } = useI18n();
  const box = (label: string, value: unknown, empty: string) => (
    <div style={{ minWidth: 0 }}>
      <div className="eyebrow">{label}</div>
      {value != null ? (
        <pre className="wf-code-block" dir="ltr" tabIndex={0} aria-label={label} style={{ margin: 0 }}>
          {prettyOperatorJson(value)}
        </pre>
      ) : (
        <StateView kind="empty" hint={empty} />
      )}
    </div>
  );
  return (
    <div
      style={{
        display: 'grid',
        gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 240px), 1fr))',
        gap: 12,
      }}
    >
      {box(t(`${M}.input`), input, t(`${M}.noSampleInputProjected`))}
      {box(t(`${M}.output`), output, t(`${M}.noSampleOutputProjected`))}
    </div>
  );
}
