import type { RefObject } from 'react';
import { Drawer } from '@/components/Drawer';
import { KvGrid, type KvRow } from '@/components/KvGrid';
import { StateView } from '@/components/StateView';
import { getReadRegistry } from '@/lib/api';
import { objectRecord } from '@/lib/data-source';
import { humanizeToken } from '@/lib/display-text';
import { useI18n } from '@/lib/i18n';
import { redactJsonForOperator } from '@/lib/operator-redaction';
import { useResource } from '@/lib/queries';

export function LegacyRecordDrawer({
  table,
  id,
  onClose,
  returnFocusRef,
}: {
  table: string;
  id: string;
  onClose: () => void;
  returnFocusRef: RefObject<HTMLElement | null>;
}) {
  const { t, locale } = useI18n();
  const query = useResource(table, id);
  const resource = objectRecord(objectRecord(getReadRegistry())[table]);
  const localized = (value: Record<string, unknown>) =>
    locale === 'ar' ? value.label_ar ?? value.label : value.label;
  const title = localized(resource);
  const rows: KvRow[] = [];
  if (query.data) {
    const data = objectRecord(redactJsonForOperator(query.data));
    rows.push({ key: 'recordId', label: t('routes.legacyRecordId'), value: id, mono: true });
    // Some registry entries declare a read projection without separate display columns.
    const columns = Array.isArray(resource.columns) && resource.columns.length
      ? resource.columns.map(objectRecord)
      : (Array.isArray(resource.select) ? resource.select : []).map((key) => ({ key }));
    const labels = objectRecord(resource.column_labels);
    const labelsAr = objectRecord(resource.column_labels_ar);
    for (const definition of columns) {
      const key = definition.key;
      if (typeof key !== 'string' || key === (resource.id_column ?? 'id')) continue;
      const value = data[key];
      if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') continue;
      const label = localized(definition) ?? (locale === 'ar' ? labelsAr[key] ?? labels[key] : labels[key]);
      rows.push({ key, label: typeof label === 'string' ? label : humanizeToken(key), value });
    }
  }

  let body = <StateView kind="empty" title={t('routes.legacyRecordUnavailable')} />;
  if (query.isPending) body = <StateView kind="loading" />;
  else if (query.isError) body = <StateView kind="error" onRetry={() => void query.refetch()} />;
  else if (query.data) body = <KvGrid rows={rows} />;

  return (
    <Drawer
      open
      title={typeof title === 'string' ? title : t('routes.legacyRecordTitle')}
      onClose={onClose}
      returnFocusRef={returnFocusRef}
    >
      {body}
    </Drawer>
  );
}
