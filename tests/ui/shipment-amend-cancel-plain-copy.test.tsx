import * as React from 'react';
import { screen } from '@testing-library/react';
import { createServerClient } from '@masarx/auth/server';
import { unwrapMessagesImport } from '@masarx/config';
import * as arRaw from '../../packages/config/messages/ar.json';
import * as consoleArRaw from '../../apps/console/messages/ar.json';
import { ShipmentAmendCancelPage } from '../../packages/ui/src/shipment-amend-cancel-page';
import { ShipmentAmendCancelForm } from '../../packages/ui/src/shipment-amend-cancel-form';
import { formatShipmentModifyFields } from '../../packages/ui/src/shipment-amend-cancel-policy';
import { createUiTranslator } from '../../packages/ui/src/i18n';
import { renderWithIntl } from './test-utils';

// The amend and cancel screen maps server policy, status, reason and field keys to catalog copy (#2140).

let formState: { status: 'idle' | 'error' | 'success'; message?: string; locked?: boolean } = { status: 'idle' };
jest.mock('react', () => {
  const actual = jest.requireActual('react');
  return { ...actual, useActionState: () => [formState, '/submit', false] };
});
jest.mock('next/cache', () => ({ revalidatePath: jest.fn() }));
jest.mock('@masarx/auth/server', () => ({ createServerClient: jest.fn() }));

type Messages = Record<string, unknown>;
type MessagesImport = Messages | { default: Messages };
const arMessages = {
  ...unwrapMessagesImport(arRaw as MessagesImport),
  ...unwrapMessagesImport(consoleArRaw as MessagesImport),
};

const shipmentId = '4d1fbd36-6b6e-4c35-acc4-5e3ad9043830';
const SERVER_KEY = /[a-z]+_[a-z_]+/;

async function inLocale(locale: string, run: () => Promise<void> | void) {
  const original = process.env.NEXT_PUBLIC_LOCALE;
  process.env.NEXT_PUBLIC_LOCALE = locale;
  try {
    await run();
  } finally {
    if (original === undefined) delete process.env.NEXT_PUBLIC_LOCALE;
    else process.env.NEXT_PUBLIC_LOCALE = original;
  }
}

const options = {
  lock_source: 'shipment_operation_policy',
  operations: {
    modify: { allowed: false, reason: 'shipment_mutation_blocked' },
    reschedule: { allowed: false, reason: 'shipment_status_not_allowed', allowed_statuses: ['pending', 'out_for_delivery'] },
    address: { allowed: true, allowed_statuses: ['pending'] },
    cancel: { allowed: true, allowed_statuses: ['pending'] },
  },
};

function renderForm(locale: 'en' | 'ar') {
  formState = { status: 'idle' };
  return renderWithIntl(
    <ShipmentAmendCancelForm
      action={jest.fn()}
      shipmentId={shipmentId}
      options={options}
      currentValues={{ trackingNumber: 'TRK-123', status: 'out_for_delivery' }}
      testIdPrefix="plain"
    />,
    locale === 'ar' ? { locale, messages: arMessages } : { locale },
  );
}

test('English form explains the route deadline and hides the lock source', () => inLocale('en', () => {
  const view = renderForm('en');
  expect(view.container.textContent).toContain('Current status: Out for delivery');
  expect(view.container.textContent).toContain('Make any changes or cancel before the delivery route is finalized.');
  expect(view.container.textContent).not.toContain('Lock source');
  expect(screen.getByText("Editing isn't available for this shipment right now.")).toBeInTheDocument();
  expect(screen.getByText('Rescheduling is only allowed for shipments with these statuses: Pending, Out for delivery.')).toBeInTheDocument();
  expect(view.container.textContent).not.toMatch(SERVER_KEY);
  view.unmount();
}));

test('Arabic form explains the route deadline and hides the lock source', () => inLocale('ar', () => {
  const view = renderForm('ar');
  expect(view.container.textContent).toContain('الحالة الحالية: خارج للتسليم');
  expect(view.container.textContent).toContain('يمكنك تعديل الشحنة أو إلغاؤها قبل اعتماد مسار التوصيل.');
  expect(view.container.textContent).not.toContain('مصدر القفل');
  expect(screen.getByText('لا يمكن تنفيذ التعديل لهذه الشحنة حاليًا.')).toBeInTheDocument();
  expect(screen.getByText('لا يمكن تنفيذ إعادة الجدولة إلا للشحنات بهذه الحالات: قيد الانتظار وخارج للتسليم.')).toBeInTheDocument();
  expect(view.container.textContent).not.toMatch(SERVER_KEY);
  view.unmount();
}));

test('server action names the operation and fields, never their keys', () => inLocale('en', async () => {
  const rpc = jest.fn(async (name: string) => (name === 'shipment_amend_cancel_options_v1'
    ? { data: { operations: { modify: { allowed: true } }, policy: { modify_allowed_fields: ['service_type'] } }, error: null }
    : { data: null, error: null }));
  (createServerClient as jest.Mock).mockReturnValue({ schema: () => ({ rpc }) });
  const tree = await ShipmentAmendCancelPage({
    appKey: 'console', appBasePath: '/console', baseHref: '/console/operations/shipment-amend-cancel',
    searchParams: { shipment_id: shipmentId }, testIdPrefix: 'plain',
  });
  const findForm = (node: React.ReactNode): React.ReactElement | null => {
    if (Array.isArray(node)) return node.map(findForm).find(Boolean) ?? null;
    if (!React.isValidElement(node)) return null;
    if (node.type === ShipmentAmendCancelForm) return node;
    return findForm((node.props as { children?: React.ReactNode }).children ?? null);
  };
  const { action } = findForm(tree)!.props as React.ComponentProps<typeof ShipmentAmendCancelForm>;
  const submit = (fields: Record<string, string>) => {
    const data = new FormData();
    data.set('shipment_id', shipmentId);
    for (const [key, value] of Object.entries(fields)) data.set(key, value);
    return action({ status: 'idle' }, data);
  };

  await expect(submit({ operation: 'reschedule', slot_date: '2026-12-20' })).resolves.toEqual({
    status: 'error',
    message: "Rescheduling isn't available: the shipment change rules couldn't be checked. Reload to try again.",
  });
  await expect(submit({ operation: 'modify', cod_amount: '10', special_instructions: 'Ring twice' })).resolves.toEqual({
    status: 'error',
    message: "These fields can't be changed for this shipment: Special instructions, COD amount.",
  });
  expect(rpc).not.toHaveBeenCalledWith('shipment_amend_cancel_v1', expect.anything());
}));

// An unfamiliar lock source stays internal. Unknown statuses and fields show words.
const UNKNOWN = {
  lockSource: 'route_freeze_lock',
  status: 'awaiting_customs_hold',
  field: 'gift_wrap_note',
};
const FALLBACK = {
  en: { lockSource: 'Lock source', codAmount: 'COD amount' },
  ar: { lockSource: 'مصدر القفل', codAmount: 'مبلغ الدفع عند الاستلام' },
};

describe.each(['en', 'ar'] as const)('%s fallbacks for unknown keys', (locale) => {
  test('form hides unknown lock sources and shows an unknown status without its key', () => inLocale(locale, () => {
    formState = { status: 'idle' };
    const view = renderWithIntl(
      <ShipmentAmendCancelForm
        action={jest.fn()}
        shipmentId={shipmentId}
        options={{
          lock_source: UNKNOWN.lockSource,
          operations: {
            ...options.operations,
            reschedule: { allowed: false, reason: 'shipment_status_not_allowed', allowed_statuses: [UNKNOWN.status] },
          },
        }}
        currentValues={{ trackingNumber: 'TRK-123', status: UNKNOWN.status }}
        testIdPrefix="plain"
      />,
      locale === 'ar' ? { locale, messages: arMessages } : { locale },
    );
    const shown = view.container.textContent ?? '';
    expect(shown).not.toContain(FALLBACK[locale].lockSource);
    expect(shown).not.toContain(UNKNOWN.lockSource);
    expect(shown).not.toContain(UNKNOWN.status);
    expect(shown).not.toMatch(SERVER_KEY);
    view.unmount();
  }));

  test('an unknown modify field is named without its key', () => inLocale(locale, () => {
    const t = createUiTranslator('ui.shipmentAmendCancel');
    const fields = formatShipmentModifyFields(['cod_amount', UNKNOWN.field], t);
    expect(fields).toContain(FALLBACK[locale].codAmount);
    expect(fields).not.toContain(UNKNOWN.field);
    expect(fields).not.toMatch(SERVER_KEY);
  }));
});
