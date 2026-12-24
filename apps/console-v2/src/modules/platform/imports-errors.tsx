// imports-errors.tsx: the errors of one import, with a file the operator can fix.
import { Button } from '@/components/Button';
import { fill, useI18n } from '@/lib/i18n';
import { importErrorsCsv, type ImportErrorRow } from './imports-list';

function saveCsv(name: string, csv: string) {
  // The byte order mark makes Excel read Arabic text correctly.
  const url = URL.createObjectURL(new Blob([`\uFEFF${csv}`], { type: 'text/csv;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

export function ImportErrors({
  errors,
  total,
  fileName,
}: {
  errors: ImportErrorRow[];
  /** All the errors the import counted; the read may return fewer rows. */
  total: number;
  fileName: string;
}) {
  const { t, tCount, fmtNumber } = useI18n();
  if (errors.length === 0) return null;
  const labels = { row: t('platformImports.errors.row'), problem: t('platformImports.errors.problem') };
  const showsPart = total > errors.length;
  return (
    <section
      data-testid="imports-errors"
      aria-label={t('platformImports.errors.title')}
      style={{ padding: '0 14px 12px' }}
    >
      <div
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
        }}
      >
        <strong>{tCount('platformImports.errors.count', Math.max(total, errors.length))}</strong>
        <Button
          size="sm"
          kind="primary"
          iconName="download"
          label={t('platformImports.errors.download')}
          onClick={() => saveCsv(fileName, importErrorsCsv(errors, labels))}
        />
      </div>
      <p className="state__hint" style={{ margin: '4px 0 8px' }}>
        {showsPart
          ? fill(t('platformImports.errors.part'), {
              shown: fmtNumber(errors.length),
              total: fmtNumber(total),
            })
          : t('platformImports.errors.howTo')}
      </p>
      <div style={{ overflowX: 'auto', maxHeight: 280 }}>
        <table className="dt__table">
          <thead>
            <tr>
              <th>{labels.row}</th>
              <th>{labels.problem}</th>
            </tr>
          </thead>
          <tbody>
            {errors.map((entry, index) => (
              <tr key={`${entry.row}-${index}`} className="is-risk">
                <td>
                  <bdi className="mono">{entry.row || '—'}</bdi>
                </td>
                <td style={{ whiteSpace: 'normal' }}>
                  <bdi>{entry.problem || '—'}</bdi>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
