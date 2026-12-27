// record-panel.tsx: the side panel of one record: its fields, its related lists, and the changes the registry allows.
import { useState } from 'react';
import { Button } from '@/components/Button';
import { CapabilityLock } from '@/components/CapabilityLock';
import { Drawer } from '@/components/Drawer';
import { KvGrid } from '@/components/KvGrid';
import { StateView } from '@/components/StateView';
import { getReadRegistry } from '@/lib/api';
import { objectRecord } from '@/lib/data-source';
import { useI18n } from '@/lib/i18n';
import { useIdentity } from '@/lib/identity';
import { prettyOperatorJson, redactJsonForOperator } from '@/lib/operator-redaction';
import { useRecord, useRecords, useRelatedResources, type RecordFilter } from '@/lib/records-queries';
import { useFieldText } from './field-text';
import {
  canRead,
  editableFields,
  hasEditableFields,
  nameField,
  readResource,
  type RecordField,
  type RecordResource,
} from './model';
import { RecordEdit } from './record-edit';
import { recordsHref } from '@/lib/records-href';
import { RecordLink } from './record-link';
import { RecordOrder } from './record-order';

type Row = Record<string, unknown>;
const NO_ROWS: Row[] = [];

export function RecordPanel({
  resource,
  id,
  onClose,
}: {
  resource: RecordResource;
  id: string;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const { user, hasCapability } = useIdentity();
  const [mode, setMode] = useState<'view' | 'edit' | 'order'>('view');
  const query = useRecord(resource.key, id);
  const row = query.data ?? undefined;
  const shown = row ? objectRecord(redactJsonForOperator(row)) : undefined;
  const fieldText = useFieldText(resource.fields, shown ? [shown] : NO_ROWS);
  const editable = editableFields(resource, { scopeType: user.access_scope_type, hasCapability })
    // A hidden secret cannot be shown, so it cannot be edited here either.
    .filter((field) => row && field.key in row && shown?.[field.key] !== '[redacted]');
  const reorder =
    resource.reorder && row && (!resource.reorder.groupKey || row[resource.reorder.groupKey])
      ? resource.reorder
      : null;
  const name = nameField(resource);
  const title = name && shown?.[name.key] ? fieldText.text(name, shown) : resource.label;

  let body = (
    <StateView kind="empty" title={t('platformRecords.gone')} hint={t('platformRecords.goneHint')} />
  );
  if (query.isPending) body = <StateView kind="loading" />;
  else if (query.isError) body = <StateView kind="error" onRetry={() => void query.refetch()} />;
  else if (row && shown) {
    if (mode === 'edit')
      body = (
        <RecordEdit
          resource={resource}
          fields={editable}
          id={id}
          row={row}
          fieldText={fieldText}
          onDone={() => setMode('view')}
        />
      );
    else if (mode === 'order')
      body = <RecordOrder resource={resource} row={row} onDone={() => setMode('view')} />;
    else {
      const present = resource.fields.filter((field) => field.key in shown);
      const isData = (field: RecordField) =>
        shown[field.key] !== null && typeof shown[field.key] === 'object' && !isList(shown[field.key]);
      body = (
        <div style={{ display: 'grid', gap: 16 }}>
          {editable.length || reorder || hasEditableFields(resource) ? (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
              {editable.length ? (
                <Button
                  kind="primary"
                  iconName="edit"
                  label={t('common.edit')}
                  onClick={() => setMode('edit')}
                  testId="record-edit-open"
                />
              ) : null}
              {!editable.length &&
              hasEditableFields(resource) &&
              resource.capabilityWrite &&
              !hasCapability(resource.capabilityWrite) ? (
                <CapabilityLock capability={resource.capabilityWrite} />
              ) : null}
              {reorder ? (
                <Button
                  kind="ghost"
                  label={t('platformRecords.changeOrder')}
                  capability={reorder.capability}
                  onClick={() => setMode('order')}
                  testId="record-order-open"
                />
              ) : null}
            </div>
          ) : null}
          <KvGrid
            rows={present
              .filter((field) => !isData(field))
              .map((field) => ({ key: field.key, label: field.label, value: fieldText.node(field, shown) }))}
          />
          {present.filter(isData).map((field) => (
            <details key={field.key}>
              <summary style={{ cursor: 'pointer', minHeight: 24 }}>{field.label}</summary>
              <pre
                dir="ltr"
                className="mono"
                style={{ margin: 0, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}
              >
                {prettyOperatorJson(shown[field.key])}
              </pre>
            </details>
          ))}
          <RelatedLists resource={resource} row={row} />
        </div>
      );
    }
  }

  return (
    <Drawer open title={title} onClose={onClose} deepLink={recordsHref(resource.key, { focus: id })}>
      {body}
    </Drawer>
  );
}

const isList = (value: unknown) => Array.isArray(value) && value.every((entry) => typeof entry !== 'object');

function RelatedLists({ resource, row }: { resource: RecordResource; row: Row }) {
  const { t, locale } = useI18n();
  const { user, hasCapability } = useIdentity();
  const related = useRelatedResources(resource.key);
  const registry = getReadRegistry();
  const lists = (related.data ?? []).flatMap((entry) => {
    const target = readResource(registry, entry.resource, locale);
    const isReadable = target && canRead(target, { scopeType: user.access_scope_type, hasCapability });
    if (!isReadable || entry.keys.some(({ from }) => row[from] == null)) return [];
    const filters = entry.keys.map(({ filter, from }) => ({
      key: filter,
      op: 'eq',
      value: String(row[from]),
    }));
    return [{ target, filters }];
  });
  return (
    <section aria-labelledby="record-related" style={{ display: 'grid', gap: 4 }}>
      <h3 id="record-related" style={{ margin: 0, fontSize: 'var(--text-sm)' }}>
        {t('platformRecords.related')}
      </h3>
      {related.isPending ? <StateView kind="loading" /> : null}
      {related.isError ? <StateView kind="error" onRetry={() => void related.refetch()} /> : null}
      {related.data && !lists.length ? (
        <p className="muted" style={{ margin: 0 }}>
          {t('platformRecords.noRelated')}
        </p>
      ) : null}
      {lists.map(({ target, filters }) => (
        <RelatedList key={target.key} target={target} filters={filters} />
      ))}
    </section>
  );
}

function RelatedList({ target, filters }: { target: RecordResource; filters: RecordFilter[] }) {
  const { t, fmtNumber } = useI18n();
  const [isOpen, setIsOpen] = useState(false);
  const query = useRecords(target.key, { filters, limit: 5 }, isOpen);
  const rows = query.data?.rows.map((row) => objectRecord(redactJsonForOperator(row))) ?? NO_ROWS;
  const fields = target.fields.filter((field) => field.type !== 'json' && field.type !== 'id').slice(0, 3);
  const fieldText = useFieldText(fields, rows);
  return (
    <details
      onToggle={(event) => setIsOpen(event.currentTarget.open)}
      style={{ borderBlockEnd: '1px solid var(--line)' }}
      data-testid={`related-${target.key}`}
    >
      <summary style={{ cursor: 'pointer', padding: '6px 0' }}>
        {target.label} {query.data ? <span className="muted">{fmtNumber(query.data.total)}</span> : null}
      </summary>
      {isOpen && query.isPending ? <StateView kind="loading" /> : null}
      {query.isError ? <StateView kind="error" onRetry={() => void query.refetch()} /> : null}
      {query.data && !rows.length ? (
        <p className="muted" style={{ margin: '0 0 8px' }}>
          {t('platformRecords.noneYet')}
        </p>
      ) : null}
      {rows.length ? (
        <>
          <ul style={{ margin: 0, padding: 0, listStyle: 'none' }}>
            {rows.map((row, index) => (
              <li key={String(row[target.idKey] ?? index)}>
                <RecordLink
                  href={recordsHref(target.key, {
                    f: JSON.stringify(filters),
                    focus: String(row[target.idKey] ?? ''),
                  })}
                  style={{
                    display: 'flex',
                    flexWrap: 'wrap',
                    gap: '2px 10px',
                    padding: '6px 0',
                    color: 'var(--ink)',
                  }}
                >
                  {fields
                    .filter((field) => row[field.key] != null)
                    .map((field) => (
                      <span key={field.key}>{fieldText.node(field, row)}</span>
                    ))}
                </RecordLink>
              </li>
            ))}
          </ul>
          <RecordLink
            href={recordsHref(target.key, { f: JSON.stringify(filters) })}
            style={{ display: 'inline-block', padding: '6px 0' }}
          >
            {t('platformRecords.openList')}
          </RecordLink>
        </>
      ) : null}
    </details>
  );
}
