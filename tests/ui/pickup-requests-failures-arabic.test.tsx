import type { ReactElement } from 'react';
import { screen } from '@testing-library/react';
import { unwrapMessagesImport } from '@masarx/config';
import * as enRaw from '../../packages/config/messages/en.json';
import * as arRaw from '../../packages/config/messages/ar.json';
import * as consoleArRaw from '../../apps/console/messages/ar.json';
import { createUiServerClient } from '@masarx/api/server';
import { PickupRequestsPage } from '../../packages/ui/src/pickup-requests-page';
import { PickupFailuresPage } from '../../packages/ui/src/pickup-failures-page';
import { loadPickupLookups } from '../../packages/ui/src/pickup-lookups';
import { loadPickupFailureRows, loadPickupRequestRows } from '../../packages/ui/src/pickup-page-shared';
import { renderWithIntl } from './test-utils';

type Messages = Record<string, unknown>;
type MessagesImport = Messages | { default: Messages };
type Tree = { [key: string]: string | Tree };
type Catalog = { ui: Record<string, Tree> };
const en = unwrapMessagesImport(enRaw as MessagesImport) as Catalog;
const ar = unwrapMessagesImport(arRaw as MessagesImport) as Catalog;
const arMessages = { ...ar, ...unwrapMessagesImport(consoleArRaw as MessagesImport) };

jest.mock('next/cache', () => ({ revalidatePath: jest.fn() }));
jest.mock('@masarx/api/server', () => ({ createUiServerClient: jest.fn() }));
jest.mock('../../packages/ui/src/pickup-lookups', () => ({ loadPickupLookups: jest.fn() }));
jest.mock('../../packages/ui/src/pickup-page-shared', () => ({
  ...jest.requireActual('../../packages/ui/src/pickup-page-shared'),
  loadPickupRequestRows: jest.fn(), loadPickupFailureRows: jest.fn(),
}));

const me = jest.fn();
beforeEach(() => {
  jest.clearAllMocks();
  (createUiServerClient as jest.Mock).mockReturnValue({ me });
  me.mockResolvedValue({ org: { id: 'tenant' }, capabilities: ['shipments.write'] });
  (loadPickupRequestRows as jest.Mock).mockResolvedValue({ rows: [], error: null });
  (loadPickupFailureRows as jest.Mock).mockResolvedValue({ rows: [], error: null });
  (loadPickupLookups as jest.Mock).mockResolvedValue({ error: null, options: {
    clients: [], senders: [], branches: [], drivers: [], vehicles: [], shipments: [],
  } });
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

// Every English string of the two pages without ICU arguments must be absent from the Arabic render.
function expectNoEnglish(container: HTMLElement) {
  const attributes = Array.from(container.querySelectorAll('[placeholder],[aria-label],[title]'))
    .flatMap((element) => ['placeholder', 'aria-label', 'title'].map((name) => element.getAttribute(name) ?? ''));
  const rendered = [container.textContent ?? '', ...attributes].join('\n');
  const english = ['pickupRequests', 'pickupFailures'].flatMap((ns) => leaves(en.ui[ns])).filter((value) => !value.includes('{'));
  expect(english.filter((value) => rendered.includes(value))).toEqual([]);
}

const text = (tree: Tree, path: string) =>
  path.split('.').reduce<string | Tree>((node, part) => (node as Tree)[part], tree) as string;

const requestProps = { appKey: 'console' as const, appBasePath: '/console', searchParams: {}, testIdPrefix: 'pickup' };
const failureProps = { appBasePath: '/console', searchParams: {}, testIdPrefix: 'pickup' };

describe.each(locales)('$name pickup pages', ({ locale, catalog, messages }: Locale) => {
  const req = catalog.ui.pickupRequests;
  const fail = catalog.ui.pickupFailures;
  const render = (ui: ReactElement) => renderWithIntl(ui, messages ? { locale, messages } : { locale });

  test('request page header, create form and empty ledger come from the catalog', () => inLocale(locale, async () => {
    const view = render(await PickupRequestsPage(requestProps));
    for (const path of ['eyebrow', 'title', 'description', 'create.helper', 'ledger.title', 'ledger.emptyTitle',
      'ledger.emptyDescription', 'fields.requestedWindowStart', 'fields.boxCount', 'fields.originAddressJson',
      'fields.originAddressHelp']) {
      expect(screen.getAllByText(text(req, path)).length).toBeGreaterThan(0);
    }
    expect(screen.getAllByText(text(req, 'create.title')).length).toBeGreaterThan(0);
    expect(screen.getByPlaceholderText(text(req, 'fields.trackingNumberPlaceholder'))).toBeInTheDocument();
    expect(screen.getByText(locale === 'ar' ? 'محمّل من pickup_requests. عدد الصفوف في هذه الصفحة: 0.' : 'Loaded from pickup_requests. 0 rows on this page.')).toBeInTheDocument();
    if (locale === 'ar') expectNoEnglish(view.container);
    view.unmount();
  }));

  test('request page blocked notice and ledger row labels come from the catalog', () => inLocale(locale, async () => {
    me.mockResolvedValue({ org: { id: 'tenant' }, capabilities: [] });
    (loadPickupRequestRows as jest.Mock).mockResolvedValue({ error: null, rows: [{
      shipment_id: 'ship-1', status: 'requested', box_count: 3, route_run_id: 'run-7',
      failed_at: '2026-11-30T08:00:00Z', failure_reason_label: 'Closed',
    }] });
    const view = render(await PickupRequestsPage(requestProps));
    expect(screen.getByText(text(req, 'blocked.title'))).toBeInTheDocument();
    // ContextNotice wraps the action in its own "next step" sentence.
    expect(view.container.textContent).toContain(text(req, 'blocked.action'));
    expect(screen.getByText(text(catalog.ui.common, 'capabilityDeniedWithKey').replace('{capability}', locale === 'ar' ? '\u2066shipments.write\u2069' : 'shipments.write'))).toBeInTheDocument();
    if (locale === 'ar') expect(view.container.textContent).toContain('\u2066shipments.write\u2069');
    for (const path of ['ledger.noOrigin', 'ledger.noWindow', 'fields.boxCount', 'ledger.routeRun', 'ledger.failedAt', 'ledger.failureReason']) {
      expect(screen.getByText(text(req, path))).toBeInTheDocument();
    }
    if (locale === 'ar') expectNoEnglish(view.container);
    view.unmount();
  }));

  test('request page unavailable state comes from the catalog', () => inLocale(locale, async () => {
    (loadPickupRequestRows as jest.Mock).mockResolvedValue({ rows: [], error: new Error('') });
    const view = render(await PickupRequestsPage(requestProps));
    for (const path of ['title', 'unavailable.description', 'unavailable.title']) {
      expect(screen.getAllByText(text(req, path)).length).toBeGreaterThan(0);
    }
    expect(view.container.textContent).toContain(text(req, 'unavailable.action'));
    if (locale === 'ar') expectNoEnglish(view.container);
    view.unmount();
  }));

  test('failure page ledger, task count and empty fallbacks come from the catalog', () => inLocale(locale, async () => {
    (loadPickupFailureRows as jest.Mock).mockResolvedValue({ error: null, rows: [{
      shipment_id: 'ship-1', tracking_number: 'TRK-1', status: 'pickup_failed', organization_id: 'tenant',
      followup_tasks: [{ task_id: 'f-1', task_type_key: 'reschedule' }, { task_id: 'f-2', task_type_key: 'escalate' }],
    }] });
    const view = render(await PickupFailuresPage(failureProps));
    for (const path of ['eyebrow', 'title', 'description', 'ledger.title', 'ledger.noTimestamp', 'ledger.organization']) {
      expect(screen.getAllByText(text(fail, path)).length).toBeGreaterThan(0);
    }
    expect(screen.getByText(locale === 'ar' ? 'محمّل من pickup_failures. صف واحد في هذه الصفحة.' : 'Loaded from pickup_failures. 1 row on this page.')).toBeInTheDocument();
    expect(screen.getByText(locale === 'ar' ? 'مهمتا متابعة' : '2 follow-up tasks')).toBeInTheDocument();
    if (locale === 'ar') expectNoEnglish(view.container);
    view.unmount();
  }));

  test('failure page empty and unavailable states come from the catalog', () => inLocale(locale, async () => {
    let view = render(await PickupFailuresPage(failureProps));
    expect(screen.getByText(text(fail, 'ledger.emptyTitle'))).toBeInTheDocument();
    expect(screen.getByText(text(fail, 'ledger.emptyDescription'))).toBeInTheDocument();
    if (locale === 'ar') expectNoEnglish(view.container);
    view.unmount();

    (loadPickupFailureRows as jest.Mock).mockResolvedValue({ rows: [], error: new Error('') });
    view = render(await PickupFailuresPage(failureProps));
    for (const path of ['unavailable.description', 'unavailable.title']) {
      expect(screen.getByText(text(fail, path))).toBeInTheDocument();
    }
    expect(view.container.textContent).toContain(text(fail, 'unavailable.action'));
    if (locale === 'ar') expectNoEnglish(view.container);
    view.unmount();
  }));
});

test('Arabic failure ledger renders the follow-up task count in its dual and many forms', () => inLocale('ar', async () => {
  for (const [count, expected] of [[2, 'مهمتا متابعة'], [11, `${new Intl.NumberFormat('ar').format(11)} مهمة متابعة`]] as const) {
    (loadPickupFailureRows as jest.Mock).mockResolvedValue({ error: null, rows: [{
      shipment_id: 'ship-1', tracking_number: 'TRK-1', status: 'pickup_failed', organization_id: 'tenant',
      followup_tasks: Array.from({ length: count }, (_, i) => ({ task_id: `f-${i}`, task_type_key: 'reschedule' })),
    }] });
    const view = renderWithIntl(await PickupFailuresPage(failureProps), { locale: 'ar', messages: arMessages });
    expect(screen.getByText(expected)).toBeInTheDocument();
    view.unmount();
  }
}));
