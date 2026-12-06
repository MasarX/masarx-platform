import * as React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { unwrapMessagesImport } from '@masarx/config';
import { createUiServerClient } from '@masarx/api/server';
import * as enRaw from '../../packages/config/messages/en.json';
import * as arRaw from '../../packages/config/messages/ar.json';
import * as consoleArRaw from '../../apps/console/messages/ar.json';
import { ServiceCatalogForm } from '../../packages/ui/src/service-catalog-form';
import { ServiceCatalogPage } from '../../packages/ui/src/service-catalog-page';
import { VehicleCreateTargetForm } from '../../packages/ui/src/vehicle-create-form';
import { VehicleCreatePage } from '../../packages/ui/src/vehicle-create-page';
import { renderWithIntl } from './test-utils';

type Messages = Record<string, unknown>;
type MessagesImport = Messages | { default: Messages };
type Tree = { [key: string]: string | Tree };
type Catalog = { ui: Record<string, Tree> };
const en = unwrapMessagesImport(enRaw as MessagesImport) as Catalog;
const ar = unwrapMessagesImport(arRaw as MessagesImport) as Catalog;
const arMessages = { ...ar, ...unwrapMessagesImport(consoleArRaw as MessagesImport) };

const refresh = jest.fn();
const toast = jest.fn();
const createServiceLevel = jest.fn();
const createServiceOffering = jest.fn();
const listResource = jest.fn();
jest.mock('server-only', () => ({}));
jest.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }));
jest.mock('@masarx/api', () => ({
  ...jest.requireActual('@masarx/api'),
  createUiClient: () => ({ createServiceLevel, createServiceOffering, listResource }),
}));
jest.mock('@masarx/api/server', () => ({ createUiServerClient: jest.fn() }));
jest.mock('../../packages/ui/src/use-toast', () => ({
  ...jest.requireActual('../../packages/ui/src/use-toast'),
  useToast: () => ({ toast }),
}));
const serverClient = createUiServerClient as jest.Mock;

const locales = [
  { name: 'English', locale: 'en', catalog: en, messages: undefined },
  { name: 'Arabic', locale: 'ar', catalog: ar, messages: arMessages },
] as const;

const leaves = (tree: Tree): string[] =>
  Object.values(tree).flatMap((value) => (typeof value === 'string' ? [value] : leaves(value)));
const english = [...leaves(en.ui.serviceCatalog), ...leaves(en.ui.vehicleCreate)].filter((value) => !value.includes('{'));

// No English string of the two namespaces may appear in an Arabic render.
function expectNoEnglish(container: HTMLElement) {
  const attributes = Array.from(container.querySelectorAll('[placeholder],[aria-label],[title]'))
    .flatMap((element) => ['placeholder', 'aria-label', 'title'].map((name) => element.getAttribute(name) ?? ''));
  const rendered = [container.textContent ?? '', ...attributes].join('\n');
  expect(english.filter((value) => rendered.includes(value))).toEqual([]);
}

const text = (tree: Tree, path: string) =>
  path.split('.').reduce<string | Tree>((node, part) => (node as Tree)[part], tree) as string;

const formProps = {
  organizationId: 'org-1',
  capabilities: ['agreements.write'],
  capabilityWrite: 'agreements.write',
  levels: [{ id: 'level-1', key: 'standard', name: 'Standard', isActive: true }],
  offerings: [{ id: 'offering-1', displayName: 'Riyadh Standard', serviceLevelName: 'Standard', branchName: 'Riyadh', isAvailable: false }],
  branches: [{ id: 'branch-1', name: 'Riyadh' }],
  zones: [{ id: 'zone-1', name: 'North', branchId: 'branch-1' }],
};

const identity = { user: { id: 'actor-a' }, org: { id: 'org-1' }, access_scope: { scope_type: 'tenant', scope_id: null }, capabilities: ['fleet.read', 'fleet.write'] };
const command = { key: 'vehicles.create', label: 'New vehicle', capability: 'fleet.write', schema_category: 'vehicle_create_form_v1' };

describe.each(locales)('service catalog and vehicle create copy in $name', ({ locale, catalog, messages }) => {
  const sc = (path: string) => text(catalog.ui.serviceCatalog, path);
  const vc = (path: string) => text(catalog.ui.vehicleCreate, path);
  const renderForm = (props: Partial<React.ComponentProps<typeof ServiceCatalogForm>> = {}) =>
    renderWithIntl(<ServiceCatalogForm {...formProps} {...props} />, { locale, ...(messages ? { messages } : {}) });
  const originalLocale = process.env.NEXT_PUBLIC_LOCALE;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.NEXT_PUBLIC_LOCALE = locale;
    createServiceLevel.mockResolvedValue({ ok: true, service_level_id: 'level-2' });
    createServiceOffering.mockResolvedValue({ ok: true, service_offering_id: 'offering-2' });
    listResource.mockResolvedValue({ items: [] });
  });
  afterEach(() => {
    if (originalLocale === undefined) delete process.env.NEXT_PUBLIC_LOCALE;
    else process.env.NEXT_PUBLIC_LOCALE = originalLocale;
  });

  test('form headings, fields, options, buttons and lists', () => {
    const { container } = renderForm();
    for (const key of ['form.addLevel', 'form.addOffering', 'list.levelsTitle', 'list.offeringsTitle']) {
      expect(screen.getByRole('heading', { name: sc(key) })).toBeInTheDocument();
    }
    for (const key of ['form.levelName', 'form.levelKey', 'form.levelDescription', 'form.displayName', 'form.priority']) {
      expect(screen.getByPlaceholderText(sc(key))).toBeInTheDocument();
    }
    for (const key of ['form.selectLevel', 'form.selectBranch', 'form.allZones']) {
      expect(screen.getByRole('option', { name: sc(key) })).toBeInTheDocument();
    }
    expect(screen.getByTestId('service-catalog-level-submit')).toHaveTextContent(sc('form.createLevel'));
    expect(screen.getByTestId('service-catalog-offering-submit')).toHaveTextContent(sc('form.createOffering'));
    expect(container).toHaveTextContent(`Standard - Riyadh - ${sc('list.unavailable')}`);
    if (locale === 'ar') expectNoEnglish(container);
  });

  test('read-only notice and empty lists', () => {
    const { container } = renderForm({ capabilities: ['agreements.read'], levels: [], offerings: [] });
    expect(screen.getByText(sc('form.readOnly'))).toBeInTheDocument();
    expect(screen.getByText(sc('list.levelsEmpty'))).toBeInTheDocument();
    expect(screen.getByText(sc('list.offeringsEmpty'))).toBeInTheDocument();
    if (locale === 'ar') expectNoEnglish(container);
  });

  test('validation and permission messages', () => {
    renderForm();
    const error = () => screen.getByTestId('service-catalog-error');
    const levelForm = screen.getByTestId('service-catalog-level-submit').closest('form')!;
    const offeringForm = screen.getByTestId('service-catalog-offering-submit').closest('form')!;
    fireEvent.submit(levelForm);
    expect(error()).toHaveTextContent(sc('errors.levelRequired'));
    fireEvent.submit(offeringForm);
    expect(error()).toHaveTextContent(sc('errors.offeringRequired'));
    fireEvent.change(screen.getByTestId('service-catalog-offering-level'), { target: { value: 'level-1' } });
    fireEvent.change(screen.getByTestId('service-catalog-offering-branch'), { target: { value: 'branch-1' } });
    fireEvent.change(screen.getByTestId('service-catalog-offering-name'), { target: { value: 'Riyadh Express' } });
    fireEvent.change(screen.getByTestId('service-catalog-offering-priority'), { target: { value: '-1' } });
    fireEvent.submit(offeringForm);
    expect(error()).toHaveTextContent(sc('errors.priorityInvalid'));
  });

  test('permission message when the role cannot write', () => {
    renderForm({ capabilities: ['agreements.read'] });
    fireEvent.change(screen.getByTestId('service-catalog-level-name'), { target: { value: 'Express' } });
    fireEvent.submit(screen.getByTestId('service-catalog-level-submit').closest('form')!);
    expect(screen.getByTestId('service-catalog-error')).toHaveTextContent(sc('errors.permissionDenied'));
    expect(createServiceLevel).not.toHaveBeenCalled();
  });

  test('pending label and created toasts', async () => {
    let finish!: (value: unknown) => void;
    createServiceLevel.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    renderForm();
    fireEvent.change(screen.getByTestId('service-catalog-level-name'), { target: { value: 'Express' } });
    fireEvent.submit(screen.getByTestId('service-catalog-level-submit').closest('form')!);
    expect(await screen.findByText(sc('form.creating'))).toBeInTheDocument();
    await act(async () => finish({ ok: true, service_level_id: 'level-2' }));
    expect(toast).toHaveBeenCalledWith({ tone: 'success', title: sc('toast.levelCreated') });

    fireEvent.change(screen.getByTestId('service-catalog-offering-level'), { target: { value: 'level-1' } });
    fireEvent.change(screen.getByTestId('service-catalog-offering-branch'), { target: { value: 'branch-1' } });
    fireEvent.change(screen.getByTestId('service-catalog-offering-name'), { target: { value: 'Riyadh Express' } });
    fireEvent.submit(screen.getByTestId('service-catalog-offering-submit').closest('form')!);
    await waitFor(() => expect(toast).toHaveBeenCalledWith({ tone: 'success', title: sc('toast.offeringCreated') }));
  });

  test('failed create toasts and messages', async () => {
    createServiceLevel.mockRejectedValue(new Error('private-error-sentinel'));
    createServiceOffering.mockRejectedValue(new Error('private-error-sentinel'));
    renderForm();
    fireEvent.change(screen.getByTestId('service-catalog-level-name'), { target: { value: 'Express' } });
    fireEvent.submit(screen.getByTestId('service-catalog-level-submit').closest('form')!);
    await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.objectContaining({
      tone: 'error', title: sc('toast.levelCreateFailed'), description: expect.stringContaining(sc('errors.levelCreateFailed')),
    })));
    expect(screen.getByTestId('service-catalog-error')).toHaveTextContent(sc('errors.levelCreateFailed'));

    fireEvent.change(screen.getByTestId('service-catalog-offering-level'), { target: { value: 'level-1' } });
    fireEvent.change(screen.getByTestId('service-catalog-offering-branch'), { target: { value: 'branch-1' } });
    fireEvent.change(screen.getByTestId('service-catalog-offering-name'), { target: { value: 'Riyadh Express' } });
    fireEvent.submit(screen.getByTestId('service-catalog-offering-submit').closest('form')!);
    await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.objectContaining({
      tone: 'error', title: sc('toast.offeringCreateFailed'), description: expect.stringContaining(sc('errors.offeringCreateFailed')),
    })));
    expect(screen.getByTestId('service-catalog-error')).toHaveTextContent(sc('errors.offeringCreateFailed'));
    expect(screen.queryByText(/private-error-sentinel/)).not.toBeInTheDocument();
  });

  test('catalog page unavailable and ready states', async () => {
    const pageClient = (registry: Promise<unknown>, levels: Promise<unknown>) => ({
      me: jest.fn().mockResolvedValue({ org: { id: 'org-1' }, capabilities: [] }),
      readRegistry: jest.fn().mockReturnValue(registry),
      listResource: jest.fn((resource: string) => (resource === 'service_level_directory' ? levels : Promise.resolve({ items: [] }))),
    });
    serverClient.mockReturnValue(pageClient(Promise.reject(new Error('down')), Promise.reject(new Error('down'))));
    const failed = renderWithIntl(await ServiceCatalogPage({ testIdPrefix: 'catalog' }) as React.ReactElement,
      { locale, ...(messages ? { messages } : {}) });
    expect(screen.getByText(sc('page.title'))).toBeInTheDocument();
    expect(screen.getByText(sc('page.description'))).toBeInTheDocument();
    expect(screen.getByText(sc('page.unavailableTitle'))).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent(sc('page.unavailable'));
    const reads = locale === 'ar'
      ? `${sc('page.reads.registry')} و${sc('page.reads.serviceLevels')}`
      : `${sc('page.reads.registry')}, ${sc('page.reads.serviceLevels')}`;
    expect(screen.getByText(sc('page.failedReads').replace('{reads}', reads))).toBeInTheDocument();
    if (locale === 'ar') expectNoEnglish(failed.container);
    failed.unmount();

    serverClient.mockReturnValue(pageClient(Promise.resolve({ resources: [] }), Promise.resolve({ items: [] })));
    const ready = renderWithIntl(await ServiceCatalogPage({ testIdPrefix: 'catalog' }) as React.ReactElement,
      { locale, ...(messages ? { messages } : {}) });
    expect(screen.getByTestId('catalog-ready')).toBeInTheDocument();
    expect(screen.getByText(sc('page.title'))).toBeInTheDocument();
    expect(screen.getByText(sc('page.contextTitle'))).toBeInTheDocument();
    expect(screen.getByText(sc('page.contextDescription'))).toBeInTheDocument();
    if (locale === 'ar') expectNoEnglish(ready.container);
  });

  test('vehicle organization picker text', async () => {
    const props = { actorId: 'actor-a', schema: { type: 'object', properties: {} }, canCreate: true,
      submitAction: jest.fn(), labels: { submit: 's', submitting: 's', succeeded: 's', failed: 's', denied: 's' } };
    const waiting = render(<VehicleCreateTargetForm {...props} organizationId={null} canSelectOrganization={false} />);
    expect(screen.getByRole('status')).toHaveTextContent(vc('form.selectOrganization'));
    if (locale === 'ar') expectNoEnglish(waiting.container);
    waiting.unmount();

    const picker = render(<VehicleCreateTargetForm {...props} organizationId={null} canSelectOrganization />);
    await waitFor(() => expect(listResource).toHaveBeenCalled());
    expect(picker.container).toHaveTextContent(vc('form.organization'));
  });

  test('vehicle create page messages and form labels', async () => {
    const schema = { type: 'object', properties: { plate_number: { type: 'string' } } };
    const ui = {
      me: jest.fn().mockResolvedValue(identity),
      commandRegistry: jest.fn().mockResolvedValue({ commands: [command] }),
      listResource: jest.fn().mockResolvedValue({ items: [{ schema }] }),
    };
    serverClient.mockReturnValue(ui);
    const page = async () => (await VehicleCreatePage({ testIdPrefix: 'vehicle' })) as React.ReactElement<any>;

    const ready = await page();
    expect(ready.props.children[1].props.children.props.labels).toEqual({
      submit: vc('labels.submit'), submitting: vc('labels.submitting'), succeeded: vc('labels.succeeded'),
      failed: vc('labels.failed'), denied: vc('labels.denied'),
    });

    const retryLabel = text(catalog.ui.feedback, 'error.action');
    const expectReadError = async (expectedMessage: string) => {
      const view = render(await page());
      expect(screen.getByTestId('vehicle-error')).toBeInTheDocument();
      expect(screen.getByRole('alert')).toHaveTextContent(expectedMessage);
      expect(screen.getByRole('button', { name: retryLabel })).toBeInTheDocument();
      if (locale === 'ar') expectNoEnglish(view.container);
      view.unmount();
    };

    ui.listResource.mockResolvedValueOnce({ items: [] });
    await expectReadError(vc('page.schemaUnavailable'));
    ui.listResource.mockRejectedValueOnce(new Error('down'));
    await expectReadError(vc('page.schemaLoadFailed'));
    ui.commandRegistry.mockResolvedValueOnce({ commands: [] });
    await expectReadError(vc('page.notConfigured'));
    ui.me.mockResolvedValueOnce({ ...identity, capabilities: [] });
    expect((await page()).props.children).toBe(vc('page.blocked'));
    ui.me.mockRejectedValueOnce(new Error('down'));
    await expectReadError(vc('page.unavailableRetry'));
  });
});
