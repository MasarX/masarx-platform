// The drawer footer explains a blocked reschedule, cancel or amend with the allowed
// statuses as a list. Each reason must list them in the active locale: the amend
// reason once fell back to the English list (",") in Arabic (#1446).
import { describe, it, expect, vi, afterEach } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import { renderWithProviders } from '@/test/render';
import { ShipmentDrawerFooter } from '@/modules/operate/shipments';
import * as ds from '@/lib/data-source';

const SHIPMENT_ID = 'shp_policy_reason_locale';
const OPTIONS_SPY = vi.spyOn(ds, 'shipment_amend_cancel_options_v1');

function blocked(operation: string, reason = 'shipment_status_not_allowed') {
  return {
    operation,
    allowed: false,
    reason,
    allowed_statuses: ['created', 'pending'],
    lock_source: 'shipment_operation_policy',
    status: 'planned',
  };
}

function renderFooter(locale: 'en' | 'ar', reason?: string) {
  OPTIONS_SPY.mockResolvedValue({
    shipment_id: SHIPMENT_ID,
    status: 'planned',
    lock_source: 'shipment_operation_policy',
    operations: {
      modify: blocked('modify', reason),
      address: blocked('address', reason),
      reschedule: blocked('reschedule', reason),
      cancel: blocked('cancel', reason),
    },
  } as Awaited<ReturnType<typeof ds.shipment_amend_cancel_options_v1>>);
  const noop = () => undefined;
  renderWithProviders(
    <ShipmentDrawerFooter
      shipment={{ id: SHIPMENT_ID } as Parameters<typeof ShipmentDrawerFooter>[0]['shipment']}
      onResort={async () => undefined}
      onOpenReschedule={noop}
      onOpenLabels={noop}
      onOpenCancelPreview={noop}
      onOpenAmend={noop}
    />,
    { locale, capabilities: ['all'] },
  );
}

const buttonTitles = () => screen.getAllByRole('button').map((button) => button.getAttribute('title'));

afterEach(() => {
  OPTIONS_SPY.mockReset();
  localStorage.removeItem('console-v2.locale');
});

describe('ShipmentDrawerFooter policy reasons', () => {
  it.each([
    ['en', 'The delivery route is final. You can no longer change or cancel this shipment.'],
    ['ar', 'اعتُمد مسار التوصيل. لم يعد بإمكانك تعديل هذه الشحنة أو إلغاؤها.'],
  ] as const)('explains the route freeze in %s', async (locale, expected) => {
    renderFooter(locale, 'shipment_route_frozen');
    await waitFor(() => expect(buttonTitles().filter((title) => title === expected)).toHaveLength(3));
  });

  // Expected values are hand-written literals (QA ruling on #1446), never built with the helper.
  it('lists the allowed statuses with the Arabic conjunction in the amend, reschedule and cancel reasons', async () => {
    renderFooter('ar');
    await waitFor(() =>
      expect(buttonTitles()).toContain(
        'تمنع سياسة الشحنة إجراء التعديل: Shipment status not allowed. الحالات المسموح بها: Created وPending.',
      ),
    );
    expect(buttonTitles()).toContain(
      'تمنع سياسة الشحنة إجراء إعادة الجدولة: Shipment status not allowed. الحالات المسموح بها: Created وPending.',
    );
    expect(buttonTitles()).toContain(
      'تمنع سياسة الشحنة إجراء الإلغاء: Shipment status not allowed. الحالات المسموح بها: Created وPending.',
    );
    expect(buttonTitles().filter((title) => title?.includes('Created, Pending'))).toEqual([]);
  });

  it('keeps the English list in English', async () => {
    renderFooter('en');
    await waitFor(() =>
      expect(
        buttonTitles().filter((title) => title?.includes('Allowed statuses: Created, Pending.')),
      ).toHaveLength(3),
    );
  });
});
