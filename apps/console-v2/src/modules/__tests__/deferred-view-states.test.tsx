import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

// These tests reset modules, and the shared palette mock would keep its first copy of the providers.
vi.unmock('@/components/DeferredPalette');

const locales = [
  {
    locale: 'en',
    direction: 'ltr',
    loading: 'Loading…',
    error: 'Something went wrong',
    hint: 'This section could not load. Try again or reload the page.',
    retry: 'Retry',
    scans: 'Scans',
    scanContent: 'No scans yet.',
    openDesigner: 'Open Label Designer',
  },
  {
    locale: 'ar',
    direction: 'rtl',
    loading: 'جارٍ التحميل…',
    error: 'حدث خطأ',
    hint: 'تعذّر تحميل هذا القسم. أعد المحاولة أو حدّث الصفحة.',
    retry: 'إعادة المحاولة',
    scans: 'عمليات المسح',
    scanContent: 'لا توجد عمليات مسح بعد.',
    openDesigner: 'فتح مصمم الملصقات',
  },
] as const;

type Copy = (typeof locales)[number];
const chunkError = 'Synthetic module download failed';

function holdImport<T>(load: () => Promise<T>) {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const pending = new Promise<void>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  const factory = vi.fn(async () => {
    await pending;
    return load();
  });
  return { factory, resolve, reject };
}

async function setupLocale(locale: Copy['locale']) {
  const [{ loadConsoleCatalog }, { renderWithProviders }] = await Promise.all([
    import('@/lib/i18n-catalog'),
    import('@/test/render'),
  ]);
  await loadConsoleCatalog(locale);
  return renderWithProviders;
}

async function openHistory(copy: Copy, user: ReturnType<typeof userEvent.setup>) {
  const [{ ShipmentContextPanel }, dataSource, renderWithProviders] = await Promise.all([
    import('../operate/shipments'),
    import('@/lib/data-source'),
    setupLocale(copy.locale),
  ]);
  const shipmentId = 'shipment-history-fixture';
  vi.spyOn(dataSource, 'ui_get_resource_v1').mockResolvedValue({
    id: shipmentId,
    tracking_number: 'SHIPMENT-HISTORY-FIXTURE',
    status: 'pending',
  });
  vi.spyOn(dataSource, 'ui_list_resource_v1').mockResolvedValue({
    rows: [],
    total: 0,
    page: 0,
    page_size: 25,
  });
  renderWithProviders(<ShipmentContextPanel shipmentId={shipmentId} />, {
    locale: copy.locale,
    capabilities: ['all'],
  });
  await user.click(await screen.findByRole('tab', { name: copy.scans }));
  return within(screen.getByRole('tabpanel', { name: copy.scans }));
}

async function openComposer(copy: Copy, user: ReturnType<typeof userEvent.setup>) {
  const [{ LabelsModule }, { ErrorBoundary }, dataSource, renderWithProviders] = await Promise.all([
    import('../platform/labels'),
    import('@/components/ErrorBoundary'),
    import('@/lib/data-source'),
    setupLocale(copy.locale),
  ]);
  vi.spyOn(dataSource, 'label_designer_get_field_catalog').mockResolvedValue({
    ok: true,
    value: {
      version: 1,
      fields: [{
        key: 'tracking_number',
        value_path: 'tracking_number',
        label_en: 'Tracking Number',
        label_ar: 'رقم التتبع',
        group: 'Shipment',
        data_type: 'string',
      }],
    },
  });
  const tenantId = 'org-label-composer-fixture';
  renderWithProviders(<ErrorBoundary><LabelsModule /></ErrorBoundary>, {
    locale: copy.locale,
    identity: {
      user: { id: 'user-label-composer-fixture', organization_id: tenantId, access_scope_type: 'tenant' },
      scope: { tenant: { id: tenantId, label: 'Label Composer Fixture', rank: 2 } },
      capabilities: ['labels.read', 'label_design.read'],
    },
  });
  const openButton = await screen.findByRole('button', { name: copy.openDesigner });
  await waitFor(() => expect(openButton).toBeEnabled());
  await user.click(openButton);
  return within(screen.getByTestId('label-designer-inline-studio'));
}

function assertSafeError(alert: HTMLElement, copy: Copy) {
  expect(within(alert).getByRole('heading', { name: copy.error })).toBeVisible();
  expect(within(alert).getByText(copy.hint)).toBeVisible();
  expect(alert).not.toHaveTextContent(chunkError);
  return within(alert).getByRole('button', { name: copy.retry });
}

afterEach(() => {
  vi.doUnmock('../operate/shipment-history');
  vi.doUnmock('../platform/label-design-composer');
  vi.restoreAllMocks();
});

describe.each(locales)('deferred Console V2 views ($locale)', (copy) => {
  it.each(['succeeds', 'fails'] as const)('opens shipment history when the import %s', async (outcome) => {
    const chunk = holdImport(() => vi.importActual<typeof import('../operate/shipment-history')>('../operate/shipment-history'));
    vi.doMock('../operate/shipment-history', chunk.factory);
    const user = userEvent.setup();
    const panel = await openHistory(copy, user);
    expect(document.documentElement).toHaveAttribute('dir', copy.direction);
    expect(panel.getByText(copy.loading)).toBeVisible();
    expect(panel.queryByText(copy.scanContent)).not.toBeInTheDocument();
    await waitFor(() => expect(chunk.factory).toHaveBeenCalled());

    if (outcome === 'fails') {
      await act(async () => { chunk.reject(new Error(chunkError)); });
      const retry = assertSafeError(await panel.findByRole('alert'), copy);
      vi.doUnmock('../operate/shipment-history');
      await user.click(retry);
    } else {
      await act(async () => { chunk.resolve(); });
    }

    expect(await panel.findByText(copy.scanContent)).toBeVisible();
    expect(panel.queryByRole('alert')).not.toBeInTheDocument();
  });

  it.each(['succeeds', 'fails'] as const)('opens the label composer when the import %s', async (outcome) => {
    // Main's module-scoped React.lazy caches its outcome across mounts.
    vi.resetModules();
    const chunk = holdImport(() => vi.importActual<typeof import('../platform/label-design-composer')>('../platform/label-design-composer'));
    vi.doMock('../platform/label-design-composer', chunk.factory);
    const user = userEvent.setup();
    const studio = await openComposer(copy, user);
    expect(document.documentElement).toHaveAttribute('dir', copy.direction);
    expect(studio.getByRole('status')).toHaveTextContent(copy.loading);
    expect(studio.queryByTestId('label-design-composer')).not.toBeInTheDocument();
    await waitFor(() => expect(chunk.factory).toHaveBeenCalled());

    if (outcome === 'fails') {
      await act(async () => { chunk.reject(new Error(chunkError)); });
      const retry = assertSafeError(await studio.findByRole('alert'), copy);
      vi.doUnmock('../platform/label-design-composer');
      await user.click(retry);
    } else {
      await act(async () => { chunk.resolve(); });
    }

    expect(await studio.findByTestId('label-design-composer')).toBeVisible();
    expect(studio.queryByRole('alert')).not.toBeInTheDocument();
  });
});
