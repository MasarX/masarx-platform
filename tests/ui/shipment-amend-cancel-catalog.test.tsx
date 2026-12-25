import * as React from 'react';
import { screen } from '@testing-library/react';
import { unwrapMessagesImport } from '@masarx/config';
import { createServerClient } from '@masarx/auth/server';
import * as enRaw from '../../packages/config/messages/en.json';
import * as arRaw from '../../packages/config/messages/ar.json';
import * as consoleArRaw from '../../apps/console/messages/ar.json';
import { ShipmentAmendCancelPage } from '../../packages/ui/src/shipment-amend-cancel-page';
import { ShipmentAmendCancelForm } from '../../packages/ui/src/shipment-amend-cancel-form';
import { renderWithIntl } from './test-utils';

type Messages = Record<string, unknown>;
type MessagesImport = Messages | { default: Messages };
type Tree = { [key: string]: string | Tree };
type Catalog = { ui: Record<string, Tree> };
const en = unwrapMessagesImport(enRaw as MessagesImport) as Catalog;
const ar = unwrapMessagesImport(arRaw as MessagesImport) as Catalog;
const arMessages = { ...ar, ...unwrapMessagesImport(consoleArRaw as MessagesImport) };

let formState: { status: 'idle' | 'error' | 'success'; message?: string; locked?: boolean } = { status: 'idle' };
jest.mock('react', () => {
  const actual = jest.requireActual('react');
  return { ...actual, useActionState: () => [formState, '/submit', false] };
});
jest.mock('next/cache', () => ({ revalidatePath: jest.fn() }));
jest.mock('@masarx/auth/server', () => ({ createServerClient: jest.fn() }));

const shipmentId = '4d1fbd36-6b6e-4c35-acc4-5e3ad9043830';
const rpc = jest.fn();
beforeEach(() => {
  jest.clearAllMocks();
  formState = { status: 'idle' };
  (createServerClient as jest.Mock).mockReturnValue({ schema: () => ({ rpc }) });
});

const locales = [
  { name: 'English', locale: 'en', catalog: en, messages: undefined },
  { name: 'Arabic', locale: 'ar', catalog: ar, messages: arMessages },
] as const;
type Locale = (typeof locales)[number];

async function inLocale(locale: string, run: () => Promise<void>) {
  const originalLocale = process.env.NEXT_PUBLIC_LOCALE;
  process.env.NEXT_PUBLIC_LOCALE = locale;
  try {
    await run();
  } finally {
    if (originalLocale === undefined) delete process.env.NEXT_PUBLIC_LOCALE;
    else process.env.NEXT_PUBLIC_LOCALE = originalLocale;
  }
}

const leaves = (tree: Tree): string[] =>
  Object.values(tree).flatMap((value) => (typeof value === 'string' ? [value] : leaves(value)));

// No English string of the namespace without ICU arguments may appear in the Arabic render.
function expectNoEnglish(container: HTMLElement) {
  const attributes = Array.from(container.querySelectorAll('[placeholder],[aria-label],[title]'))
    .flatMap((element) => ['placeholder', 'aria-label', 'title'].map((name) => element.getAttribute(name) ?? ''));
  const rendered = [container.textContent ?? '', ...attributes].join('\n');
  const english = leaves(en.ui.shipmentAmendCancel).filter((value) => !value.includes('{'));
  expect(english.filter((value) => rendered.includes(value))).toEqual([]);
}

const text = (tree: Tree, path: string) =>
  path.split('.').reduce<string | Tree>((node, part) => (node as Tree)[part], tree) as string;
const fill = (template: string, values: Record<string, string>) =>
  Object.entries(values).reduce((acc, [key, value]) => acc.replace(`{${key}}`, value), template);

// Arabic hour agreement: one and two are words, 3-10 take the plural, 11 and up the singular.
const arNumber = new Intl.NumberFormat('ar');
const arCancelWindow = (hours: string) =>
  `لا يُسمح بالإلغاء إلا خلال أول ${hours} من إنشاء الشحنة.`;
const arHours: Array<[number, string]> = [
  [1, 'ساعة واحدة'],
  [2, 'ساعتين'],
  [3, `${arNumber.format(3)} ساعات`],
  [24, `${arNumber.format(24)} ساعة`],
  [100, `${arNumber.format(100)} ساعة`],
];

const pageProps = (search: Record<string, string>) => ({
  appKey: 'console' as const, appBasePath: '/console', baseHref: '/console/operations/shipment-amend-cancel',
  searchParams: search, testIdPrefix: 'amend',
});

const blockedOptions = {
  operations: {
    modify: { allowed: false },
    reschedule: { allowed: false, reason: 'shipment_status_not_allowed', allowed_statuses: ['pending', 'created'] },
    cancel: { allowed: false, reason: 'shipment_delete_window_expired', window_hours: 24, allowed_statuses: ['pending'] },
    return: { allowed: false, reason: 'shipment_delete_window_expired' },
  },
  current_values: { status: 'pending' },
};

function findForm(node: React.ReactNode): React.ReactElement | null {
  if (Array.isArray(node)) {
    for (const child of node) {
      const match = findForm(child);
      if (match) return match;
    }
    return null;
  }
  if (!React.isValidElement(node)) return null;
  if (node.type === ShipmentAmendCancelForm) return node;
  return findForm((node.props as { children?: React.ReactNode }).children ?? null);
}

async function submitWith(fields: Record<string, string>) {
  const tree = await ShipmentAmendCancelPage(pageProps({ shipment_id: shipmentId }));
  const { action } = findForm(tree)!.props as React.ComponentProps<typeof ShipmentAmendCancelForm>;
  const formData = new FormData();
  formData.set('shipment_id', shipmentId);
  for (const [key, value] of Object.entries(fields)) formData.set(key, value);
  return action({ status: 'idle' }, formData);
}

// Options allow every operation but `return` with the given modify fields; the change RPC returns `result`.
function mockRpc(result: { data?: unknown; error?: unknown } | (() => never)) {
  rpc.mockImplementation(async (name: string) => {
    if (name === 'shipment_amend_cancel_options_v1') {
      return { data: { operations: {
        modify: { allowed: true }, reschedule: { allowed: true }, address: { allowed: true },
        cancel: { allowed: true }, bogus: { allowed: true },
      }, policy: { modify_allowed_fields: ['service_type'] } }, error: null };
    }
    if (typeof result === 'function') result();
    return { data: null, error: null, ...result };
  });
}

describe.each(locales)('$name shipment amend and cancel', ({ locale, catalog, messages }: Locale) => {
  const sac = catalog.ui.shipmentAmendCancel;
  const backToShipments = text(catalog.ui.shipmentCreate, 'backToShipments');
  const render = (ui: React.ReactElement) => renderWithIntl(ui, messages ? { locale, messages } : { locale });

  test('explains route freeze both on display and when it occurs during submission', () => inLocale(locale, async () => {
    const reason = 'shipment_route_frozen';
    const frozen = { allowed: false, reason };
    const view = render(<ShipmentAmendCancelForm action={jest.fn()} shipmentId={shipmentId}
      options={{ operations: { modify: frozen, cancel: frozen }, policy: { modify_allowed_fields: ['service_type'] } }}
      currentValues={{ status: 'pending' }} testIdPrefix="amend" />);
    expect(screen.getByTestId('amend-modify-submit')).toBeDisabled();
    expect(screen.getByTestId('amend-cancel-submit')).toBeDisabled();
    expect(screen.getByTestId('amend-cancel-form')).not.toHaveTextContent(text(sac, 'allowedStatuses'));
    expect(screen.getAllByText(text(sac, 'blockedRouteFrozen'))).toHaveLength(2);
    expect(view.container.textContent).not.toContain(reason);
    if (locale === 'ar') expectNoEnglish(view.container);
    view.unmount();

    mockRpc({ data: { ok: false, error: { code: reason }, lock_state: frozen } });
    await expect(submitWith({ operation: 'cancel' })).resolves.toEqual({
      status: 'error', message: text(sac, 'blockedRouteFrozen'),
    });
  }));

  test('missing shipment notice comes from the catalog', () => inLocale(locale, async () => {
    const view = render(await ShipmentAmendCancelPage(pageProps({})));
    for (const key of ['pageTitle', 'pageDescriptionMissingShipment', 'shipmentIdRequired', 'shipmentIdRequiredDetail']) {
      expect(screen.getByText(text(sac, key))).toBeInTheDocument();
    }
    // ContextNotice wraps the action in its own "next step" sentence.
    expect(view.container.textContent).toContain(text(sac, 'shipmentIdRequiredAction'));
    expect(screen.getByRole('link', { name: text(sac, 'openShipments') })).toBeInTheDocument();
    if (locale === 'ar') expectNoEnglish(view.container);
    view.unmount();
  }));

  test('options load error comes from the catalog', () => inLocale(locale, async () => {
    rpc.mockResolvedValue({ data: null, error: { message: 'permission denied' } });
    const view = render(await ShipmentAmendCancelPage(pageProps({ shipment_id: shipmentId })));
    for (const key of ['pageTitle', 'pageDescriptionLoadError', 'loadOptionsFailed']) {
      expect(screen.getByText(text(sac, key))).toBeInTheDocument();
    }
    expect(view.container.textContent).toContain(text(sac, 'loadOptionsAction'));
    expect(view.container.textContent).toContain(text(sac, 'optionsUnavailable'));
    expect(screen.getByRole('link', { name: backToShipments })).toBeInTheDocument();
    if (locale === 'ar') expectNoEnglish(view.container);
    view.unmount();
  }));

  test('page header, form labels and policy blocks come from the catalog', () => inLocale(locale, async () => {
    rpc.mockResolvedValue({ data: blockedOptions, error: null });
    const view = render(await ShipmentAmendCancelPage(pageProps({ shipment_id: shipmentId })));
    for (const key of ['pageTitle', 'pageDescription', 'executionTitle', 'executionDescription', 'sectionTitle']) {
      expect(screen.getByText(text(sac, key))).toBeInTheDocument();
    }
    expect(screen.getByRole('link', { name: backToShipments })).toBeInTheDocument();
    expect(view.container.textContent).toContain(text(catalog.ui.pickupOperations, 'kinds.shipment'));
    expect(screen.getByLabelText(text(sac, 'saShortAddressOptional'))).toHaveAttribute('name', 'sa_short_code');
    expect(screen.getByLabelText(text(sac, 'latitudeOptional'))).toHaveAttribute('name', 'latitude');
    expect(screen.getByLabelText(text(sac, 'longitudeOptional'))).toHaveAttribute('name', 'longitude');
    const op = (name: string) => text(sac, `operationNames.${name}`);
    expect(screen.getByText(fill(text(sac, 'blockedReason'), { operation: op('modify') }))).toBeInTheDocument();
    expect(screen.getByText(fill(text(sac, 'blockedStatuses'), { operation: op('reschedule'), statuses: locale === 'ar' ? 'قيد الانتظار وتم الإنشاء' : 'Pending, Created' }))).toBeInTheDocument();
    expect(screen.getByText(fill(text(sac, 'blockedNotReturned'), { operation: op('address') }))).toBeInTheDocument();
    expect(screen.getByText(locale === 'ar'
      ? arCancelWindow(`${arNumber.format(24)} ساعة`)
      : fill(text(sac, 'blockedCancelWindowHours'), { hours: '24' }))).toBeInTheDocument();
    expect(screen.getByText(text(sac, 'blockedCancelWindowExpired'))).toBeInTheDocument();
    expect(view.container.textContent).toContain(`${text(sac, 'allowedStatuses')}: ${text(sac, 'noStatusesConfigured')}`);
    if (locale === 'ar') expectNoEnglish(view.container);
    view.unmount();
  }));

  test('form fallback error and success messages come from the catalog', () => inLocale(locale, async () => {
    const props = { action: jest.fn(), shipmentId, options: {}, currentValues: {}, testIdPrefix: 'amend' };
    formState = { status: 'error' };
    const failed = render(<ShipmentAmendCancelForm {...props} />);
    expect(screen.getByTestId('amend-error')).toHaveTextContent(text(sac, 'amendCancelFailedMessage'));
    failed.unmount();
    formState = { status: 'success' };
    const saved = render(<ShipmentAmendCancelForm {...props} />);
    expect(screen.getByTestId('amend-success')).toHaveTextContent(text(sac, 'shipmentUpdated'));
    saved.unmount();
  }));

  test('server action validation messages come from the catalog', () => inLocale(locale, async () => {
    mockRpc({});
    const tree = await ShipmentAmendCancelPage(pageProps({ shipment_id: shipmentId }));
    const { action } = findForm(tree)!.props as React.ComponentProps<typeof ShipmentAmendCancelForm>;
    const invalid = new FormData();
    invalid.set('shipment_id', 'not-a-shipment');
    await expect(action({ status: 'idle' }, invalid)).resolves.toMatchObject({ message: text(sac, 'chooseValidShipment') });

    const cases: Array<[Record<string, string>, string]> = [
      [{ operation: 'return' }, fill(text(sac, 'blockedNotReturned'), { operation: text(sac, 'operationNames.return') })],
      [{ operation: 'bogus' }, text(sac, 'chooseValidOperation')],
      [{ operation: 'modify' }, text(sac, 'enterFieldToModify')],
      [{ operation: 'modify', cod_amount: '10' }, fill(text(sac, 'modifyFieldsNotAllowed'), { fields: text(sac, 'codAmount') })],
      [{ operation: 'reschedule' }, text(sac, 'choosePromisedDeliveryDate')],
      [{ operation: 'address', line1: 'Line' }, text(sac, 'addressRequired')],
    ];
    for (const [fields, message] of cases) {
      await expect(submitWith(fields)).resolves.toMatchObject({ status: 'error', message });
    }
  }));

  test('server action outcome messages come from the catalog', () => inLocale(locale, async () => {
    const modify = { operation: 'modify', service_type: 'express' };
    const outcomes: Array<[Parameters<typeof mockRpc>[0], Record<string, string>, { status: string; message: string }]> = [
      [{ data: { workflow_status: 'completed' } }, modify, { status: 'success', message: text(sac, 'operationCompleted.modify') }],
      [{ data: { workflow_status: 'completed' } }, { operation: 'cancel' }, { status: 'success', message: text(sac, 'operationCompleted.cancel') }],
      [{ data: { workflow_status: 'completed', already_processed: true } }, modify, { status: 'success', message: text(sac, 'changeAlreadyProcessed') }],
      [{ data: { workflow_status: 'queued', workflow_run_id: 'run-7' } }, modify, { status: 'success', message: fill(text(sac, 'changeQueued'), { runId: 'run-7' }) }],
      [{ data: { workflow_status: 'failed' } }, modify, { status: 'error', message: text(sac, 'changeNotCompleted') }],
      [{ data: { workflow_status: 'queued' } }, modify, { status: 'error', message: text(sac, 'outcomeUnknown') }],
      [() => { throw new Error('network'); }, modify,
        { status: 'error', message: fill(text(sac, 'failedDoNotResubmit'), { error: text(sac, 'amendCancelFailedMessage') }) }],
    ];
    for (const [result, fields, expected] of outcomes) {
      mockRpc(result);
      await expect(submitWith(fields)).resolves.toMatchObject(expected);
    }
    // The page load succeeds; only the action's own options read fails.
    rpc.mockReset();
    rpc.mockResolvedValueOnce({ data: { operations: { modify: { allowed: true } } }, error: null });
    const tree = await ShipmentAmendCancelPage(pageProps({ shipment_id: shipmentId }));
    const { action } = findForm(tree)!.props as React.ComponentProps<typeof ShipmentAmendCancelForm>;
    rpc.mockResolvedValue({ data: null, error: { message: 'policy failed' } });
    const formData = new FormData();
    formData.set('shipment_id', shipmentId);
    formData.set('operation', 'modify');
    await expect(action({ status: 'idle' }, formData)).resolves.toMatchObject({ status: 'error', message: text(sac, 'policyUnavailable') });
  }));
});

test('Arabic cancel window hours agree with the count', () => inLocale('ar', async () => {
  for (const [hours, phrase] of arHours) {
    const options = { operations: { cancel: { allowed: false, reason: 'shipment_delete_window_expired', window_hours: hours } } };
    const view = renderWithIntl(
      <ShipmentAmendCancelForm action={jest.fn()} shipmentId={shipmentId} options={options} currentValues={{}} testIdPrefix="amend" />,
      { locale: 'ar', messages: arMessages },
    );
    expect(screen.getByText(arCancelWindow(phrase))).toBeInTheDocument();
    view.unmount();
  }
}));
