import * as React from 'react';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { unwrapMessagesImport } from '@masarx/config';
import * as enRaw from '../../packages/config/messages/en.json';
import * as arRaw from '../../packages/config/messages/ar.json';
import * as consoleArRaw from '../../apps/console/messages/ar.json';
import { ShipmentManualCreateForm } from '../../packages/ui/src/shipment-manual-create-form';
import { ShipmentManualCreatePage } from '../../packages/ui/src/shipment-manual-create-page';
import { ShipmentStatusStepper } from '../../packages/ui/src/shipment-status-stepper';
import { renderWithIntl } from './test-utils';

type Messages = Record<string, unknown>;
type MessagesImport = Messages | { default: Messages };
type Tree = { [key: string]: string | Tree };
type Catalog = { ui: Record<string, Tree> };
const en = unwrapMessagesImport(enRaw as MessagesImport) as Catalog;
const ar = unwrapMessagesImport(arRaw as MessagesImport) as Catalog;
const arMessages = { ...ar, ...unwrapMessagesImport(consoleArRaw as MessagesImport) };

const push = jest.fn();
const toast = jest.fn();
const createShipment = jest.fn();
const rpc = jest.fn();
const unsavedGuard = jest.fn();
const serverClient = { me: jest.fn(), readRegistry: jest.fn(), listResource: jest.fn() };

jest.mock('next/navigation', () => ({ useRouter: () => ({ push }) }));
jest.mock('@masarx/api', () => ({
  ...jest.requireActual('@masarx/api'),
  createUiClient: () => ({ createShipment, rpc }),
}));
jest.mock('@masarx/api/server', () => ({ createUiServerClient: () => serverClient }));
jest.mock('../../packages/ui/src/use-toast', () => ({
  ...jest.requireActual('../../packages/ui/src/use-toast'),
  useToast: () => ({ toast }),
}));
jest.mock('../../packages/ui/src/use-unsaved-changes', () => ({
  useUnsavedChangesGuard: (options: unknown) => unsavedGuard(options),
}));

beforeEach(() => {
  jest.clearAllMocks();
  serverClient.me.mockResolvedValue({ org: { id: 'org-1', name: 'Synthetic Org' }, capabilities: [], access_scope: null });
  serverClient.readRegistry.mockResolvedValue({ resources: [], scopes: [] });
  serverClient.listResource.mockResolvedValue({ items: [] });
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

// No English string of the two namespaces without ICU arguments may appear in the Arabic render.
function expectNoEnglish(container: HTMLElement) {
  const attributes = Array.from(container.querySelectorAll('[placeholder],[aria-label],[title]'))
    .flatMap((element) => ['placeholder', 'aria-label', 'title'].map((name) => element.getAttribute(name) ?? ''));
  const rendered = [container.textContent ?? '', ...attributes].join('\n');
  const english = [...leaves(en.ui.shipmentCreate), ...leaves(en.ui.shipmentCreatePage)]
    .filter((value) => !value.includes('{'));
  expect(english.filter((value) => rendered.includes(value))).toEqual([]);
}

const offerings = [{ id: 'offering-1', displayName: 'Synthetic offering', serviceLevelKey: 'standard' }];
const prefix = 'create';
const formProps = {
  appBasePath: '/console',
  organizationId: 'org-1',
  organizationName: 'Synthetic Org',
  accessScope: { scope_type: 'tenant', scope_id: 'tenant-1' },
  capabilities: ['shipments.write'],
  capabilityWrite: 'shipments.write',
  testIdPrefix: prefix,
  serviceOfferings: offerings,
};

describe.each(locales)('$name manual shipment create', ({ locale, catalog, messages }: Locale) => {
  const sc = catalog.ui.shipmentCreate as Record<string, string>;
  const statusOptions = catalog.ui.shipmentCreate.statusOptions as Record<string, string>;
  const serviceLevels = (catalog.ui.resourceDetail as { values: { service_level: Record<string, string> } }).values.service_level;
  const page = catalog.ui.shipmentCreatePage as Record<string, string>;
  const render = (ui: React.ReactElement) => renderWithIntl(ui, messages ? { locale, messages } : { locale });
  const fill = (template: string, detail: string) => template.replace('{detail}', detail);

  async function fillRequired(user: ReturnType<typeof userEvent.setup>) {
    await user.type(screen.getByTestId(`${prefix}-service-type`), 'delivery');
    await user.selectOptions(screen.getByTestId(`${prefix}-service-offering`), 'offering-1');
    await user.type(screen.getByTestId(`${prefix}-client-id`), 'client-1');
  }

  test('form labels, placeholders and options come from the catalog', () => inLocale(locale, async () => {
    const view = render(<ShipmentManualCreateForm {...formProps} />);
    for (const key of [
      'organization', 'sessionScope', 'clientIdLabel', 'senderIdLabel', 'fieldServiceType', 'serviceOffering',
      'fieldStatus', 'fieldTrackingNumber', 'fieldClientReference', 'fieldCarrierReference', 'destinationAddressCapture',
      'destinationLine1', 'destinationCity', 'saShortAddressOptional', 'latitudeOptional', 'longitudeOptional',
    ]) {
      expect(screen.getByText(sc[key])).toBeInTheDocument();
    }
    expect(screen.getByTestId(`${prefix}-scope`)).toHaveTextContent(sc.tenantScope);
    for (const [testId, key] of [
      ['client-id', 'clientIdPlaceholder'], ['sender-id', 'senderIdPlaceholder'],
      ['service-type', 'serviceTypePlaceholder'],
      ['tracking-number', 'trackingNumberPlaceholder'], ['client-reference', 'clientReferencePlaceholder'],
      ['carrier-reference', 'carrierReferencePlaceholder'],
    ]) {
      expect(screen.getByTestId(`${prefix}-${testId}`)).toHaveAttribute('placeholder', sc[key]);
    }
    const offering = within(screen.getByTestId(`${prefix}-service-offering`));
    expect(offering.getByRole('option', { name: sc.selectActiveOffering })).toBeInTheDocument();
    expect(offering.getByRole('option', { name: `Synthetic offering (${serviceLevels.standard})` })).toHaveValue('offering-1');
    const status = within(screen.getByTestId(`${prefix}-status`));
    expect(status.getByRole('option', { name: statusOptions.pending })).toHaveValue('pending');
    expect(status.getByRole('option', { name: statusOptions.created })).toHaveValue('created');
    expect(screen.getByTestId(`${prefix}-cancel`)).toHaveTextContent(sc.backToShipments);
    expect(screen.getByTestId(`${prefix}-submit`)).toHaveTextContent(sc.createShipment);
    expect(unsavedGuard).toHaveBeenCalledWith(expect.objectContaining({ warningMessage: sc.unsavedDraftWarning }));
    if (locale === 'ar') {
      expectNoEnglish(view.container);
      expect(screen.getByTestId(`${prefix}-service-type`)).not.toHaveAttribute('placeholder', 'delivery');
    }
  }));

  test.each([
    ['client', 'clientScope'], ['sender', 'senderScope'], ['platform', 'platformScope'], ['other', 'scopedSession'],
  ])('%s scope label comes from the catalog', (scopeType, key) => inLocale(locale, async () => {
    render(<ShipmentManualCreateForm {...formProps} accessScope={{ scope_type: scopeType, scope_id: 'scope-1' }} />);
    expect(screen.getByTestId(`${prefix}-scope`)).toHaveTextContent(sc[key]);
  }));

  test('empty offerings, missing organization and permission notices come from the catalog', () => inLocale(locale, async () => {
    const view = render(<ShipmentManualCreateForm {...formProps} organizationId={null} organizationName={null}
      serviceOfferings={[]} capabilities={[]} />);
    expect(screen.getByTestId(`${prefix}-organization`)).toHaveTextContent(sc.unavailable);
    expect(screen.getByRole('option', { name: sc.noActiveOfferings })).toBeInTheDocument();
    expect(screen.getByTestId(`${prefix}-permissions`)).toHaveTextContent(sc.noCreatePermissionSurface);
    view.unmount();
    render(<ShipmentManualCreateForm {...formProps} capabilityWrite={null} />);
    expect(screen.getByTestId(`${prefix}-permissions`)).toHaveTextContent(sc.permissionsUnavailableSession);
  }));

  test('missing service offering message comes from the catalog', () => inLocale(locale, async () => {
    const user = userEvent.setup();
    render(<ShipmentManualCreateForm {...formProps} />);
    await user.type(screen.getByTestId(`${prefix}-service-type`), 'delivery');
    await user.click(screen.getByTestId(`${prefix}-submit`));
    expect(await screen.findByTestId(`${prefix}-error`)).toHaveTextContent(sc.serviceOfferingRequired);
    expect(createShipment).not.toHaveBeenCalled();
  }));

  test('incomplete destination address message comes from the catalog', () => inLocale(locale, async () => {
    const user = userEvent.setup();
    render(<ShipmentManualCreateForm {...formProps} />);
    await fillRequired(user);
    await user.type(screen.getByTestId(`${prefix}-address-city`), 'Riyadh');
    await user.click(screen.getByTestId(`${prefix}-submit`));
    expect(await screen.findByTestId(`${prefix}-error`)).toHaveTextContent(sc.destinationAddressRequired);
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ tone: 'error', title: sc.createFailed }));
    expect(createShipment).not.toHaveBeenCalled();
  }));

  test('failed workflow outcome messages come from the catalog', () => inLocale(locale, async () => {
    const user = userEvent.setup();
    createShipment.mockResolvedValue({ shipment_id: 'shipment-1', status: 'failed' });
    render(<ShipmentManualCreateForm {...formProps} />);
    await fillRequired(user);
    await user.click(screen.getByTestId(`${prefix}-submit`));
    const message = fill(sc.outcomeUnverifiedDetail, sc.creationNotCompleted);
    expect(await screen.findByTestId(`${prefix}-error`)).toHaveTextContent(message);
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: sc.outcomeUnverifiedTitle, description: message }));
  }));

  test('accepted but pending message comes from the catalog', () => inLocale(locale, async () => {
    const user = userEvent.setup();
    createShipment.mockResolvedValue({ workflow_status: 'queued', workflow_run_id: 'run-1' });
    render(<ShipmentManualCreateForm {...formProps} />);
    await fillRequired(user);
    await user.click(screen.getByTestId(`${prefix}-submit`));
    expect(await screen.findByTestId(`${prefix}-accepted`)).toHaveTextContent(sc.requestAcceptedPending);
  }));

  test('completed create message comes from the catalog', () => inLocale(locale, async () => {
    const user = userEvent.setup();
    createShipment.mockResolvedValue({ shipment_id: 'shipment-1', operation: 'reused', tracking_number: 'TRK-1' });
    render(<ShipmentManualCreateForm {...formProps} />);
    await fillRequired(user);
    await user.click(screen.getByTestId(`${prefix}-submit`));
    expect(await screen.findByTestId(`${prefix}-accepted`)).toHaveTextContent(sc.creationCompleted);
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ tone: 'success', title: sc.existingShipmentReused }));
  }));

  test('saved but unconfirmed readback messages and buttons come from the catalog', () => inLocale(locale, async () => {
    const user = userEvent.setup();
    createShipment.mockResolvedValue({ shipment_id: 'shipment-1', operation: 'inserted', workflow_status: 'completed' });
    rpc.mockRejectedValueOnce(new Error('synthetic readback outage'));
    render(<ShipmentManualCreateForm {...formProps} requirePersistedReadback />);
    await fillRequired(user);
    await user.click(screen.getByTestId(`${prefix}-submit`));
    // The readback fallback detail is reworded by #739, so only the catalog sentence is pinned here.
    expect(await screen.findByTestId(`${prefix}-error`)).toHaveTextContent(fill(sc.savedConfirmationPending, '').trim());
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: sc.savedConfirmationPendingTitle }));
    const submit = screen.getByTestId(`${prefix}-submit`);
    expect(submit).toHaveTextContent(sc.checkPersistedShipment);
    let resolveReadback: (value: { visible: boolean }) => void = () => undefined;
    rpc.mockReturnValueOnce(new Promise((resolve) => { resolveReadback = resolve; }));
    await user.click(submit);
    await waitFor(() => expect(submit).toHaveTextContent(sc.checking));
    resolveReadback({ visible: true });
    expect(await screen.findByTestId(`${prefix}-accepted`)).toHaveTextContent(sc.creationCompleted);
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ tone: 'success', title: sc.shipmentCreated }));
  }));

  test('page header and section come from the catalog', () => inLocale(locale, async () => {
    const view = render(await ShipmentManualCreatePage({ appBasePath: '/console', testIdPrefix: prefix }));
    for (const key of ['title', 'manualDescription', 'sectionTitle', 'manualSectionDescription']) {
      expect(screen.getAllByText(page[key]).length).toBeGreaterThan(0);
    }
    if (locale === 'ar') expectNoEnglish(view.container);
  }));

  test('scoped sender session displays human-readable scope names instead of raw UUIDs and submits canonical values', () => inLocale(locale, async () => {
    const user = userEvent.setup();
    const senderUuid = 'c9021073-19c8-4fab-91bd-3a8fa033a49c';
    const clientUuid = 'a11b22c3-44d5-4e6f-8a9b-0c1d2e3f4a5b';
    const orgUuid = '305f8169-1111-4222-8333-444455556666';
    createShipment.mockResolvedValue({ shipment_id: 'shipment-scoped', operation: 'inserted', tracking_number: 'TRK-SCOPED' });

    const view = render(
      <ShipmentManualCreateForm
        {...formProps}
        appBasePath="/portal"
        organizationId={orgUuid}
        organizationName="MasarX Express"
        accessScope={{ scope_type: 'sender', scope_id: senderUuid, scope_label: 'Al-Noor Trading' }}
        scopeOptions={[
          { scope_type: 'sender', scope_id: senderUuid, scope_label: 'Al-Noor Trading' },
          { scope_type: 'client', scope_id: clientUuid, scope_label: 'Al-Noor Retail' },
        ]}
      />
    );

    expect(screen.getByTestId(`${prefix}-organization`).querySelector('bdi')).toHaveTextContent('MasarX Express');
    expect(screen.getByTestId(`${prefix}-scope`).querySelector('bdi')).toHaveTextContent('Al-Noor Trading');
    expect(screen.getByTestId(`${prefix}-sender-scope-id`).querySelector('bdi')).toHaveTextContent('Al-Noor Trading');
    expect(screen.getByTestId(`${prefix}-client-scope-id`).querySelector('bdi')).toHaveTextContent('Al-Noor Retail');
    expect(view.container.textContent).not.toContain(senderUuid);
    expect(view.container.textContent).not.toContain(clientUuid);
    expect(view.container.textContent).not.toContain(orgUuid);

    await user.type(screen.getByTestId(`${prefix}-service-type`), sc.serviceTypePlaceholder);
    await user.selectOptions(screen.getByTestId(`${prefix}-service-offering`), 'offering-1');
    await user.click(screen.getByTestId(`${prefix}-submit`));

    await waitFor(() => expect(createShipment).toHaveBeenCalledWith(expect.objectContaining({
      clientId: null,
      senderId: senderUuid,
      serviceType: 'delivery',
      serviceOfferingId: 'offering-1',
    })));
    if (locale === 'ar') expectNoEnglish(view.container);
  }));

  test('scoped client session resolves label from scope options and submits canonical client UUID', () => inLocale(locale, async () => {
    const user = userEvent.setup();
    const clientUuid = 'b01ce98d-0c59-49cd-9db3-d0382c583b32';
    createShipment.mockResolvedValue({ shipment_id: 'shipment-client', operation: 'inserted', tracking_number: 'TRK-CLIENT' });

    const view = render(
      <ShipmentManualCreateForm
        {...formProps}
        appBasePath="/portal"
        accessScope={{ scope_type: 'client', scope_id: clientUuid }}
        scopeOptions={[{ scope_type: 'client', scope_id: clientUuid, scope_label: 'Riyadh Retail' }]}
      />
    );

    expect(screen.getByTestId(`${prefix}-client-scope-id`).querySelector('bdi')).toHaveTextContent('Riyadh Retail');
    expect(screen.getByTestId(`${prefix}-scope`).querySelector('bdi')).toHaveTextContent('Riyadh Retail');
    expect(view.container.textContent).not.toContain(clientUuid);

    await user.type(screen.getByTestId(`${prefix}-service-type`), sc.serviceTypePlaceholder);
    await user.selectOptions(screen.getByTestId(`${prefix}-service-offering`), 'offering-1');
    await user.click(screen.getByTestId(`${prefix}-submit`));

    await waitFor(() => expect(createShipment).toHaveBeenCalledWith(expect.objectContaining({
      clientId: clientUuid,
      serviceType: 'delivery',
    })));
  }));

  test('fallback never leaks raw UUIDs when scope or org labels are missing or UUID-shaped', () => inLocale(locale, async () => {
    const senderUuid = 'c9021073-19c8-4fab-91bd-3a8fa033a49c';
    const orgUuid = '305f8169-1111-4222-8333-444455556666';

    const view = render(
      <ShipmentManualCreateForm
        {...formProps}
        appBasePath="/portal"
        organizationId={orgUuid}
        organizationName={orgUuid}
        accessScope={{ scope_type: 'sender', scope_id: senderUuid, scope_label: senderUuid }}
        scopeOptions={[]}
      />
    );

    expect(screen.getByTestId(`${prefix}-organization`).querySelector('bdi')).toHaveTextContent('REF-305F6666');
    expect(screen.getByTestId(`${prefix}-scope`).querySelector('bdi')).toHaveTextContent('REF-C902A49C');
    expect(screen.getByTestId(`${prefix}-client-scope-id`).querySelector('bdi')).toHaveTextContent('REF-C902A49C');
    expect(screen.getByTestId(`${prefix}-sender-scope-id`).querySelector('bdi')).toHaveTextContent('REF-C902A49C');
    expect(view.container.textContent).not.toContain(senderUuid);
    expect(view.container.textContent).not.toContain(orgUuid);
  }));

  test('portal page renders human-readable sender scope and localized service controls', () => inLocale(locale, async () => {
    const senderUuid = 'c9021073-19c8-4fab-91bd-3a8fa033a49c';
    const orgUuid = '305f8169-1111-4222-8333-444455556666';
    serverClient.me.mockResolvedValue({
      org: { id: orgUuid, name: null },
      capabilities: ['shipments.write'],
      access_scope: { scope_type: 'sender', scope_id: senderUuid, scope_label: 'Jeddah Fulfillment' },
    });
    serverClient.readRegistry.mockResolvedValue({
      resources: [{ key: 'shipments', capability_write: 'shipments.write' }],
      scopes: [
        { scope_type: 'tenant', scope_id: orgUuid, scope_label: 'Saudi Express' },
        { scope_type: 'sender', scope_id: senderUuid, scope_label: 'Jeddah Fulfillment' },
      ],
    });
    serverClient.listResource.mockResolvedValue({
      items: [{ id: 'offering-1', display_name: 'Jeddah Next Day', service_level_key: 'next_day' }],
    });

    const view = render(await ShipmentManualCreatePage({ appBasePath: '/portal', testIdPrefix: prefix }));
    expect(screen.getByTestId(`${prefix}-organization`).querySelector('bdi')).toHaveTextContent('Saudi Express');
    expect(screen.getByTestId(`${prefix}-sender-scope-id`).querySelector('bdi')).toHaveTextContent('Jeddah Fulfillment');
    expect(screen.getByTestId(`${prefix}-client-scope-id`).querySelector('bdi')).toHaveTextContent('Jeddah Fulfillment');
    expect(screen.getByTestId(`${prefix}-service-type`)).toHaveAttribute('placeholder', sc.serviceTypePlaceholder);
    expect(within(screen.getByTestId(`${prefix}-service-offering`)).getByRole('option', {
      name: `Jeddah Next Day (${serviceLevels.next_day})`,
    })).toHaveValue('offering-1');
    expect(view.container.textContent).not.toContain(senderUuid);
    expect(view.container.textContent).not.toContain(orgUuid);
    if (locale === 'ar') {
      expectNoEnglish(view.container);
      expect(view.container.textContent).not.toContain('next_day');
      expect(screen.getByTestId(`${prefix}-service-type`)).not.toHaveAttribute('placeholder', 'delivery');
    }
  }));

  test('status stepper accessible name comes from the catalog', () => inLocale(locale, async () => {
    render(<ShipmentStatusStepper status="pending" />);
    expect(screen.getByRole('group', { name: (catalog.ui.shipmentStepper as Record<string, string>).ariaLabel }))
      .toBeInTheDocument();
  }));
});
