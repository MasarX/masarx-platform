// record-order.tsx: puts the records of one group in order, for resources whose registry entry has an order field.
import { useState } from 'react';
import { Button } from '@/components/Button';
import { Icon } from '@/components/Icon';
import { StateView } from '@/components/StateView';
import { pushToast } from '@/components/toastStore';
import { fill, useI18n } from '@/lib/i18n';
import { exportRecords, useReorderRecords, type RecordFilter } from '@/lib/records-queries';
import { useQuery } from '@tanstack/react-query';
import { qk } from '@/lib/queries';
import { nameField, type RecordResource } from './model';
import { refusalText } from './record-edit';

type Row = Record<string, unknown>;

export function RecordOrder({
  resource,
  row,
  onDone,
}: {
  resource: RecordResource;
  row: Row;
  onDone: () => void;
}) {
  const { orderKey, groupKey } = resource.reorder!;
  const filters: RecordFilter[] = groupKey ? [{ key: groupKey, op: 'eq', value: String(row[groupKey]) }] : [];
  // The server refuses part of a group, so the whole group is read, not the page on screen.
  const group = useQuery({
    queryKey: [...qk.list(resource.key), 'order', filters] as const,
    queryFn: () => exportRecords(resource.key, { filters, sort: { key: orderKey, dir: 'asc' } }),
  });
  if (group.isPending) return <StateView kind="loading" />;
  if (group.isError || group.data.isCut)
    return <StateView kind="error" onRetry={() => void group.refetch()} />;
  return <OrderList key={group.dataUpdatedAt} resource={resource} rows={group.data.rows} onDone={onDone} />;
}

function OrderList({
  resource,
  rows,
  onDone,
}: {
  resource: RecordResource;
  rows: Row[];
  onDone: () => void;
}) {
  const { t, fmtNumber } = useI18n();
  const reorder = useReorderRecords(resource.key);
  const [order, setOrder] = useState(rows);
  const label = nameField(resource);
  const nameOf = (row: Row, index: number) =>
    String((label && row[label.key]) || fill(t('platformRecords.position'), { n: fmtNumber(index + 1) }));

  function move(index: number, by: number) {
    setOrder((current) => {
      const next = [...current];
      const [row] = next.splice(index, 1);
      next.splice(index + by, 0, row!);
      return next;
    });
  }

  async function save() {
    try {
      await reorder.mutateAsync(order.map((row) => String(row[resource.idKey])));
      pushToast(t('platformRecords.orderSaved'), 'good');
      onDone();
    } catch {
      // The alert says what the server refused.
    }
  }

  return (
    <div style={{ display: 'grid', gap: 12 }} data-testid="record-order">
      <ol style={{ margin: 0, padding: 0, listStyle: 'none' }}>
        {order.map((row, index) => (
          <li
            key={String(row[resource.idKey])}
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 8,
              padding: '6px 0',
              borderBottom: '1px solid var(--line)',
            }}
          >
            <span className="muted">{fmtNumber(index + 1)}</span>
            <bdi style={{ flex: 1, minWidth: 0, overflowWrap: 'anywhere' }}>{nameOf(row, index)}</bdi>
            <button
              type="button"
              className="icon-btn"
              disabled={index === 0}
              aria-label={fill(t('platformRecords.moveUp'), { name: nameOf(row, index) })}
              onClick={() => move(index, -1)}
            >
              <Icon name="up" size={14} />
            </button>
            <button
              type="button"
              className="icon-btn"
              disabled={index === order.length - 1}
              aria-label={fill(t('platformRecords.moveDown'), { name: nameOf(row, index) })}
              onClick={() => move(index, 1)}
            >
              <Icon name="chevD" size={14} />
            </button>
          </li>
        ))}
      </ol>
      {reorder.isError ? (
        <p role="alert" style={{ margin: 0, color: 'var(--danger)' }}>
          {refusalText(reorder.error, t)}
        </p>
      ) : null}
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, justifyContent: 'flex-end' }}>
        <Button kind="ghost" label={t('common.cancel')} onClick={onDone} disabled={reorder.isPending} />
        <Button
          kind="primary"
          label={t('platformRecords.saveOrder')}
          onClick={() => void save()}
          disabled={reorder.isPending || order.every((row, index) => row === rows[index])}
          testId="record-order-save"
        />
      </div>
    </div>
  );
}
