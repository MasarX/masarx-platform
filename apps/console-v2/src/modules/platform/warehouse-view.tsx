// warehouse-view.tsx: how warehouse transfers are shown. The board, the count
// check and the plain names for stored codes. No reads or writes happen here.
import type { KeyboardEvent, ReactNode } from 'react';
import { Chip, type ChipKind } from '@/components/Chip';
import { lookupRow } from '@/lib/api';
import { fill, useI18n } from '@/lib/i18n';
import { ToolFacts } from './tool-tabs';
import { isCounted, missingPercent, transferCodeLabel, type TransferView } from './warehouse-codes';

export function TransferStatusChip({ status }: { status: string }) {
  const { t } = useI18n();
  const tone = lookupRow('warehouse_transfer_status', status)?.tone as ChipKind | undefined;
  return <Chip label={transferCodeLabel('status', status, t)} kind={tone ?? 'neutral'} size="xs" />;
}

/** "JED-N → RUH-N", kept left to right because branch codes are Latin. */
export function TransferRoute({ transfer }: { transfer: TransferView }) {
  return <bdi dir="ltr">{`${transfer.from_branch_id ?? '—'} → ${transfer.to_branch_id ?? '—'}`}</bdi>;
}

/** Received against expected. A transfer that has not arrived has no difference yet. */
export function TransferCount({ transfer }: { transfer: TransferView }) {
  const { fmtNumber } = useI18n();
  return (
    <bdi dir="ltr" className="mono">
      {`${fmtNumber(transfer.received_count)} / ${fmtNumber(transfer.item_count)}`}
    </bdi>
  );
}

export function TransferBoard({
  columns,
  transfers,
  onOpen,
}: {
  columns: string[];
  transfers: TransferView[];
  onOpen: (transfer: TransferView) => void;
}) {
  const { t, tCount, fmtNumber } = useI18n();
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>, transfer: TransferView) => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    onOpen(transfer);
  };
  return (
    <div className="kanban" data-testid="warehouse-board">
      {columns.map((stage) => {
        const cards = transfers.filter((transfer) => transfer.status === stage);
        const title = transferCodeLabel('status', stage, t);
        return (
          <section key={stage} className="kanban__col" aria-label={title}>
            <div className="kanban__col-head">
              <span className="kanban__col-title">{title}</span>
              <span className="kanban__col-count">{fmtNumber(cards.length)}</span>
            </div>
            <div className="kanban__col-body">
              {cards.length === 0 ? (
                <p className="state__hint">{t('platformWarehouse.view.emptyColumn')}</p>
              ) : null}
              {cards.map((transfer) => (
                <div
                  key={transfer.id}
                  className={`kanban__card ${transfer.variance_flag ? 'is-risk' : ''}`}
                  style={{ cursor: 'pointer' }}
                  onClick={() => onOpen(transfer)}
                  onKeyDown={(event) => onKeyDown(event, transfer)}
                  role="button"
                  tabIndex={0}
                >
                  <div className="kanban__card-head">
                    <bdi className="kanban__card-id">{transfer.transfer_code ?? transfer.id}</bdi>
                    {transfer.variance_flag ? (
                      <Chip
                        label={tCount('platformWarehouse.view.missingItems', transfer.variance_count ?? 0)}
                        kind="warn"
                        size="xs"
                      />
                    ) : null}
                  </div>
                  <TransferRoute transfer={transfer} />
                  <div className="kanban__card-meta" style={{ direction: 'inherit' }}>
                    {fill(tCount('platformWarehouse.warehouseModule.items', transfer.item_count), {
                      received_count: fmtNumber(transfer.received_count),
                    })}
                  </div>
                  {transfer.hold_reason ? (
                    <div className="kanban__card-meta" style={{ direction: 'inherit' }}>
                      <bdi>{transfer.hold_reason}</bdi>
                    </div>
                  ) : null}
                </div>
              ))}
            </div>
          </section>
        );
      })}
    </div>
  );
}

/** The count check: expected, received and what is missing, first in the side panel. */
export function TransferCountCheck({ transfer }: { transfer: TransferView }) {
  const { t, tCount, fmtNumber } = useI18n();
  const counted = isCounted(transfer);
  const missing = transfer.variance_count ?? 0;
  const difference: ReactNode = counted ? (
    <bdi className="mono">{fmtNumber(missing)}</bdi>
  ) : (
    t('platformWarehouse.view.notCountedYet')
  );
  return (
    <section data-testid="warehouse-count-check" aria-label={t('platformWarehouse.view.countCheck')}>
      {transfer.variance_flag ? (
        <div className="card" style={{ marginBottom: 10 }}>
          <Chip
            label={fill(t('platformWarehouse.view.missingShare'), {
              items: tCount('platformWarehouse.view.missingItems', missing),
              percent: fmtNumber(missingPercent(transfer)),
            })}
            kind="danger"
            size="xs"
          />
          {transfer.hold_reason ? (
            <p style={{ margin: '6px 0 0' }}>
              <bdi>{transfer.hold_reason}</bdi>
            </p>
          ) : null}
        </div>
      ) : null}
      <ToolFacts
        rows={[
          [
            t('platformWarehouse.view.expected'),
            <bdi key="expected" className="mono">
              {fmtNumber(transfer.item_count)}
            </bdi>,
          ],
          [
            t('platformWarehouse.view.received'),
            <bdi key="received" className="mono">
              {fmtNumber(transfer.received_count)}
            </bdi>,
          ],
          [t('platformWarehouse.view.missing'), difference],
          [
            t('platformWarehouse.warehouseModule.colStatus'),
            <TransferStatusChip key="status" status={transfer.status} />,
          ],
        ]}
      />
    </section>
  );
}
