// Opens the shared shipment panel from any screen. The panel is the largest module in Console, so
// it loads with the first open instead of with every screen that can open it.
import { DeferredView } from '@/components/DeferredView';
import type { UseDrawerHandle } from '@/hooks/useOverlay';
import { englishT, type Translate } from '@/lib/i18n';
import type { Shipment } from './shipments';

const loadShipmentPanel = () => import('./shipments');

export interface OpenShipmentContextDrawerOptions {
  fallbackShipment?: Partial<Shipment> | null;
  initialTab?: string;
  deepLink?: boolean;
}

export function openShipmentContextDrawer(
  drawer: Pick<UseDrawerHandle, 'open'>,
  shipmentId: string,
  options: OpenShipmentContextDrawerOptions = {},
  t: Translate = englishT,
): void {
  drawer.open({
    title: t('shipments.drawer.shipmentContext'),
    size: 'xl',
    deepLink:
      options.deepLink === false ? undefined : `/operate/shipments?focus=${encodeURIComponent(shipmentId)}`,
    body: (
      <DeferredView load={loadShipmentPanel}>
        {({ ShipmentContextPanel }) => (
          <ShipmentContextPanel
            shipmentId={shipmentId}
            fallbackShipment={
              options.fallbackShipment ? ({ ...options.fallbackShipment, id: shipmentId } as Shipment) : null
            }
            initialTab={options.initialTab ?? 'timeline'}
          />
        )}
      </DeferredView>
    ),
  });
}
