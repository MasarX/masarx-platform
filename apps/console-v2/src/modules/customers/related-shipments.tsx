import { Button } from '@/components/Button';
import { Chip, type ChipKind } from '@/components/Chip';
import { StateView } from '@/components/StateView';
import { lookupRow } from '@/lib/api';
import { CAP } from '@/lib/capabilities';
import { englishT, fill, useT, type Translate } from '@/lib/i18n';
import { useFmtDate } from './customer-dates';

export interface CustomerRelatedShipmentRow extends Record<string, unknown> {
  id: string;
  tracking_number?: string | null;
  client_reference_number?: string | null;
  status?: string | null;
  service_type?: string | null;
  recipient_label?: string | null;
  destination_city?: string | null;
  promised_delivery_date?: string | null;
}

interface RelatedShipmentsPanelProps {
  canReadShipments: boolean;
  error?: unknown;
  isLoading?: boolean;
  rows: CustomerRelatedShipmentRow[];
  scopeLabel: string;
  onOpenShipment: (shipment: CustomerRelatedShipmentRow) => void;
}

function readableShipmentError(error: unknown, t: Translate = englishT): string {
  return error instanceof Error ? error.message : String(error ?? t('customers.related.detailsUnavailable'));
}

export function RelatedShipmentsPanel({
  canReadShipments,
  error,
  isLoading = false,
  rows,
  scopeLabel,
  onOpenShipment,
}: RelatedShipmentsPanelProps) {
  const t = useT();
  const fmtDate = useFmtDate();
  if (!canReadShipments) {
    return (
      <StateView
        kind="denied"
        capability={CAP.SHIPMENTS_READ}
        title={t('customers.related.hiddenTitle')}
        hint={t('customers.related.hiddenHint')}
      />
    );
  }

  if (isLoading) {
    return <StateView kind="loading" title={t('customers.related.loadingTitle')} hint={t('customers.related.loadingHint')} />;
  }

  if (error) {
    return (
      <StateView
        kind="error"
        title={t('customers.related.unavailable')}
        hint={readableShipmentError(error, t)}
      />
    );
  }

  if (rows.length === 0) {
    return (
      <StateView
        kind="empty"
        title={t('customers.related.emptyTitle')}
        hint={fill(t('customers.related.emptyHint'), { scope: scopeLabel })}
      />
    );
  }

  return (
    <div style={{ display: 'grid', gap: 8 }}>
      {rows.map((shipment) => {
        const tracking = shipment.tracking_number ?? shipment.id;
        const status = shipment.status ? lookupRow('shipment_status', shipment.status) : null;
        const service = shipment.service_type;
        return (
          <div
            key={shipment.id}
            className="card"
            style={{ display: 'grid', gap: 6, padding: 10 }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
              <strong><bdi>{tracking}</bdi></strong>
              {shipment.status ? (
                <Chip
                  label={<bdi>{status?.label ?? shipment.status}</bdi>}
                  kind={(status?.tone as ChipKind | undefined) ?? 'neutral'}
                  size="xs"
                />
              ) : null}
            </div>
            <div style={{ color: 'var(--ink-3)', fontSize: 11 }}>
              {[
                shipment.client_reference_number,
                service ? (lookupRow('service_type', service)?.label ?? service) : null,
                shipment.recipient_label,
                shipment.destination_city,
                shipment.promised_delivery_date ? fmtDate(shipment.promised_delivery_date) : null,
              ]
                .filter(Boolean)
                .map((part, index) => (
                  <span key={index}>
                    {index ? ' · ' : null}
                    <bdi style={{ display: 'inline-block' }}>{part}</bdi>
                  </span>
                ))}
            </div>
            <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
              <Button
                label={t('customers.related.openShipment')}
                iconName="package"
                kind="ghost"
                capability={CAP.SHIPMENTS_READ}
                onClick={() => onOpenShipment(shipment)}
              />
            </div>
          </div>
        );
      })}
    </div>
  );
}
