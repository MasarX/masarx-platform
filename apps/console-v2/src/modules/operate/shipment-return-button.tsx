// Opens the return request form: for one shipment in its panel, or for any shipment from Amend & cancel.
import { lazy, Suspense, useState } from 'react';
import { Button } from '@/components/Button';
import { CAP } from '@/lib/capabilities';
import { useI18n } from '@/lib/i18n';
import type { ReturnTarget } from './shipment-return-form';

const ShipmentReturnForm = lazy(() =>
  import('./shipment-return-form').then((module) => ({ default: module.ShipmentReturnForm })),
);

export function ShipmentReturnButton({ shipment }: { shipment?: ReturnTarget }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button
        label={t('shipmentReturn.request')}
        iconName="rotate"
        capability={CAP.SHIPMENTS_WRITE}
        onClick={() => setOpen(true)}
      />
      {open ? (
        <Suspense fallback={null}>
          <ShipmentReturnForm shipment={shipment} onClose={() => setOpen(false)} />
        </Suspense>
      ) : null}
    </>
  );
}
