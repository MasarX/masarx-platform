// shipments-low-ratings.test.tsx — #2582: the Shipments list shows each delivered shipment's
// customer rating as a chip (stars and n/5), offers a URL-synced "Low ratings" view of 1-2 star
// deliveries, and lets callers who may open support cases follow a low rating up through the
// existing Support cases "New case" form, pre-linked to the shipment. Every rating read goes
// through the `feedback_events` registry resource and fails closed.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactElement } from 'react';
import {
  RouterContextProvider,
  createBrowserHistory,
  createRootRoute,
  createRouter,
} from '@tanstack/react-router';
import { renderWithProviders } from '@/test/render';
import { findUntranslated } from '@/test/helpers/untranslated';
import * as apiMod from '@/lib/api';
import { clearToasts } from '@/components/toastStore';
import { readSupportCaseShipmentPrefill, supportCaseFollowUpHref } from '@/lib/support-case-prefill';
import { ShipmentsModule } from '../shipments';
import { FeedbackTab } from '../shipment-feedback-tab';
import { SupportCasesModule } from '@/modules/support/cases';
import en from '@/lib/seed-raw/i18n/areas/en/shipments';
import ar from '@/lib/seed-raw/i18n/areas/ar/shipments';
import enCases from '@/lib/seed-raw/i18n/areas/en/support-cases';
import arCases from '@/lib/seed-raw/i18n/areas/ar/support-cases';

type Row = Record<string, unknown> & { id: string; tracking_number: string };

function shipmentRow(id: string, tracking: string, status: string): Row {
  return {
    id,
    tracking_number: tracking,
    status,
    service_type: 'delivery',
    client_reference_number: `REF-${tracking}`,
    client_label: 'Rating Client',
    recipient_label: 'Rating Recipient',
    destination_city: 'Riyadh',
    cod_amount: 0,
    cod_currency: 'SAR',
    active_task_count: 0,
  };
}

const RATED_FOUR = shipmentRow('shp_2582_four', 'RATE2582FOUR', 'delivered');
const RATED_TWO = shipmentRow('shp_2582_two', 'RATE2582TWO', 'delivered');
const UNRATED = shipmentRow('shp_2582_pending', 'RATE2582PENDING', 'pending');
const OFF_PAGE = shipmentRow('shp_2582_off_page', 'RATE2582OFFPAGE', 'delivered');

const feedback = (shipment: Row, rating: number, submittedAt: string) => ({
  id: `fb_${shipment.id}`,
  shipment_id: shipment.id,
  rating,
  channel: 'web',
  comment: null,
  submitted_at: submittedAt,
  created_at: submittedAt,
});
const ALL_FEEDBACK = [
  feedback(RATED_FOUR, 4, '2026-12-16T10:00:00Z'),
  feedback(RATED_TWO, 2, '2026-12-16T11:00:00Z'),
  feedback(OFF_PAGE, 1, '2026-12-16T12:00:00Z'),
];
// postgrest-js returns a plain error object, not an Error instance.
const DENIED = {
  message: 'permission denied for table feedback_events',
  code: '42501',
  details: null,
  hint: null,
};

const page = (rows: unknown[]) => ({ rows, total: rows.length, page: 0, page_size: 100 }) as never;
// Without a RouterProvider the router never reloads its own location, so a navigation back to the
// start URL would look like a no-op; reloading on every history change keeps it current.
const makeRouter = () => {
  const next = createRouter({ routeTree: createRootRoute(), history: createBrowserHistory() });
  next.history.subscribe(() => void next.load());
  return next;
};

let feedbackRows: Array<Record<string, unknown>> | { reject: unknown };
let feedbackRequests: Array<Record<string, unknown>>;
let shipmentLookups: Array<Record<string, unknown>>;
let router: ReturnType<typeof makeRouter>;

function feedbackFor(filter: Record<string, unknown>) {
  feedbackRequests.push(filter);
  if (!Array.isArray(feedbackRows)) throw feedbackRows.reject;
  return feedbackRows.filter((row) => Object.entries(filter).every(([key, value]) => row[key] === value));
}

beforeEach(() => {
  window.history.pushState(null, '', '/operate/shipments');
  clearToasts();
  feedbackRows = ALL_FEEDBACK;
  feedbackRequests = [];
  shipmentLookups = [];
  router = makeRouter();

  const realList = apiMod.ui_list_resource_v1;
  vi.spyOn(apiMod, 'ui_list_resource_v1').mockImplementation(async (resource, opts) => {
    const filter = (opts?.filter ?? {}) as Record<string, unknown>;
    if (resource === 'feedback_events') return page(feedbackFor(filter));
    if (resource === 'shipment_directory') return page([]);
    if (resource !== 'shipments') return realList(resource, opts);
    if (filter.identifier) {
      shipmentLookups.push(filter);
      return page([RATED_FOUR, RATED_TWO, UNRATED, OFF_PAGE].filter((row) => row.id === filter.identifier));
    }
    return page([RATED_FOUR, RATED_TWO, UNRATED]);
  });
  const realComplete = apiMod.ui_list_resource_complete;
  vi.spyOn(apiMod, 'ui_list_resource_complete').mockImplementation(async (resource, opts) => {
    if (resource === 'feedback_events')
      return page(feedbackFor((opts?.filter ?? {}) as Record<string, unknown>));
    if (resource === 'shipments') return apiMod.ui_list_resource_v1(resource, opts);
    return realComplete(resource, opts);
  });
});

afterEach(() => {
  router.history.destroy();
  vi.restoreAllMocks();
  clearToasts();
  localStorage.removeItem('console-v2.locale');
});

function renderInRouter(ui: ReactElement, opts: Parameters<typeof renderWithProviders>[1] = {}) {
  return renderWithProviders(<RouterContextProvider router={router}>{ui}</RouterContextProvider>, {
    capabilities: ['all'],
    ...opts,
  });
}

/** Starts the router at `url`, so its own location matches the page the test opens. */
function startAt(url: string) {
  window.history.pushState(null, '', url);
  router.history.destroy();
  router = makeRouter();
}

const tableBody = () => document.querySelector('.dt__table tbody') as HTMLElement;
const rowFor = (shipment: Row) =>
  Array.from(tableBody().querySelectorAll('tr')).find((tr) =>
    tr.textContent?.includes(shipment.tracking_number),
  ) as HTMLElement | undefined;
const headerTexts = () =>
  Array.from(document.querySelectorAll('.dt__table thead th')).map((th) => th.textContent ?? '');
const hasRatingColumn = () => headerTexts().some((text) => text.includes(en.shipments.ratings.column));
const chipIn = (shipment: Row) => rowFor(shipment)?.querySelector<HTMLElement>('.rating-chip') ?? null;

async function waitForList() {
  await waitFor(() => expect(tableBody()).toHaveTextContent(UNRATED.tracking_number));
}

const LOCALES = [
  { locale: 'en', region: 'en-US', catalog: en },
  { locale: 'ar', region: 'ar-EG', catalog: ar },
] as const;

describe.each(LOCALES)('Shipments rating chip ($region)', ({ locale, region, catalog }) => {
  const copy = catalog.shipments.ratings;
  const num = (value: number) => new Intl.NumberFormat(region).format(value);

  it('shows stars and n/5 on rated delivered rows, with the full rating for screen readers', async () => {
    vi.spyOn(navigator, 'languages', 'get').mockReturnValue([region]);
    renderInRouter(<ShipmentsModule />, { locale });
    await waitFor(() => expect(chipIn(RATED_FOUR)).not.toBeNull());

    expect(headerTexts().some((text) => text.includes(copy.column))).toBe(true);
    const chip = chipIn(RATED_FOUR)!;
    expect(chip.dataset.rating).toBe('4');
    const visible = chip.querySelector('[aria-hidden="true"]')!;
    expect(visible.textContent).toBe(`★★★★☆ ${num(4)}/${num(5)}`);
    expect(visible.querySelector('bdi')?.textContent).toBe(`${num(4)}/${num(5)}`);
    const spoken = copy.chipLabel.replace('{rating}', num(4)).replace('{max}', num(5));
    expect(within(chip).getByText(spoken)).toHaveClass('sr-only');
    expect(findUntranslated(chip)).toEqual([]);

    // A low rating keeps its stars and text; colour is never the only cue.
    expect(chipIn(RATED_TWO)?.querySelector('[aria-hidden="true"]')?.textContent).toBe(
      `★★☆☆☆ ${num(2)}/${num(5)}`,
    );
    expect(chipIn(UNRATED)).toBeNull();

    // Only delivered rows are looked up, one registry read per shipment.
    const perShipment = feedbackRequests
      .filter((filter) => 'shipment_id' in filter)
      .map((filter) => filter.shipment_id);
    expect(perShipment).toEqual(expect.arrayContaining([RATED_FOUR.id, RATED_TWO.id]));
    expect(perShipment).not.toContain(UNRATED.id);
  });
});

describe('Shipments ratings fail closed', () => {
  it('hides every chip, the column and the view when the feedback read is denied', async () => {
    feedbackRows = { reject: DENIED };
    renderInRouter(<ShipmentsModule />);
    await waitForList();
    await waitFor(() => expect(feedbackRequests.length).toBeGreaterThan(0));

    await waitFor(() => expect(headerTexts().length).toBeGreaterThan(0));
    expect(hasRatingColumn()).toBe(false);
    expect(document.querySelector('.rating-chip')).toBeNull();
    expect(screen.queryByTestId('shipments-low-ratings-filter')).toBeNull();
    expect(tableBody()).toHaveTextContent(RATED_FOUR.tracking_number);
  });

  it('reads no rating when the caller lacks the capability the registry names', async () => {
    const realRegistry = apiMod.getReadRegistry();
    vi.spyOn(apiMod, 'getReadRegistry').mockReturnValue({
      ...(realRegistry as Record<string, unknown>),
      feedback_events: {
        ...(realRegistry as Record<string, Record<string, unknown>>).feedback_events,
        capability_read: 'feedback.read',
      },
    } as never);
    renderInRouter(<ShipmentsModule />, {
      capabilities: ['shipments.read', 'shipments.write', 'support.read', 'support.write'],
    });
    await waitForList();

    expect(feedbackRequests).toEqual([]);
    expect(hasRatingColumn()).toBe(false);
    expect(screen.queryByTestId('shipments-low-ratings-filter')).toBeNull();
  });

  it('reads no rating when the registry has no feedback resource', async () => {
    const { feedback_events: _omitted, ...rest } = apiMod.getReadRegistry() as Record<string, unknown>;
    vi.spyOn(apiMod, 'getReadRegistry').mockReturnValue(rest as never);
    renderInRouter(<ShipmentsModule />);
    await waitForList();

    expect(feedbackRequests).toEqual([]);
    expect(document.querySelector('.rating-chip')).toBeNull();
  });
});

describe('Shipments "Low ratings" view', () => {
  it('lists only 1-2 star deliveries, newest first, syncs the URL and resets', async () => {
    const user = userEvent.setup();
    startAt('/operate/shipments?client=cl_2582');
    renderInRouter(<ShipmentsModule />);
    await waitForList();

    const toggle = await screen.findByTestId('shipments-low-ratings-filter');
    expect(toggle).toHaveAttribute('aria-pressed', 'false');
    await user.click(toggle);

    await waitFor(() => expect(router.history.location.search).toBe('?client=cl_2582&view=low_ratings'));
    await waitFor(() => expect(tableBody()).toHaveTextContent(OFF_PAGE.tracking_number));
    expect(screen.getByTestId('shipments-low-ratings-filter')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('shipments-low-ratings-filter')).toHaveTextContent('✓');
    expect(screen.getByTestId('shipments-low-ratings-status')).toHaveTextContent(
      en.shipments.ratings.lowActive,
    );

    const rows = Array.from(tableBody().querySelectorAll('tr')).map((tr) => tr.textContent ?? '');
    expect(rows).toHaveLength(2);
    expect(rows[0]).toContain(OFF_PAGE.tracking_number);
    expect(rows[1]).toContain(RATED_TWO.tracking_number);
    expect(tableBody()).not.toHaveTextContent(RATED_FOUR.tracking_number);
    expect(tableBody()).not.toHaveTextContent(UNRATED.tracking_number);
    expect(feedbackRequests).toEqual(expect.arrayContaining([{ rating: 1 }, { rating: 2 }]));
    // The off-page shipment is read with the list's own scope filter.
    expect(shipmentLookups).toContainEqual(
      expect.objectContaining({ client_id: 'cl_2582', identifier: OFF_PAGE.id }),
    );
    expect(chipIn(OFF_PAGE)?.dataset.rating).toBe('1');

    await user.click(screen.getByRole('button', { name: en.shipments.ratings.clearFilter }));
    await waitFor(() => expect(router.history.location.search).toBe('?client=cl_2582'));
    await waitFor(() => expect(tableBody()).toHaveTextContent(UNRATED.tracking_number));
    expect(screen.getByTestId('shipments-low-ratings-filter')).toHaveAttribute('aria-pressed', 'false');
  });

  it('opens from the URL and shows the empty state with a reset when nothing is rated low', async () => {
    const user = userEvent.setup();
    feedbackRows = [feedback(RATED_FOUR, 4, '2026-12-16T10:00:00Z')];
    startAt('/operate/shipments?view=low_ratings');
    renderInRouter(<ShipmentsModule />, { locale: 'ar' });

    expect(await screen.findByText(ar.shipments.ratings.lowEmpty)).toBeInTheDocument();
    expect(screen.getByTestId('shipments-low-ratings-filter')).toHaveAttribute('aria-pressed', 'true');
    expect(findUntranslated(document.querySelector('.rating-filter-bar') as HTMLElement)).toEqual([]);

    await user.click(screen.getByRole('button', { name: ar.shipments.ratings.clearFilter }));
    await waitFor(() => expect(router.history.location.search).toBe(''));
    await waitFor(() => expect(tableBody()).toHaveTextContent(RATED_FOUR.tracking_number));
  });

  it('shows a denied state, not a partial list, when the low-ratings read is denied', async () => {
    startAt('/operate/shipments?view=low_ratings');
    let calls = 0;
    const listSpy = vi.mocked(apiMod.ui_list_resource_v1);
    const mocked = listSpy.getMockImplementation()!;
    listSpy.mockImplementation(async (resource, opts) => {
      if (resource === 'feedback_events' && (opts?.filter as Record<string, unknown>)?.rating != null) {
        calls += 1;
        throw DENIED;
      }
      return mocked(resource, opts);
    });
    renderInRouter(<ShipmentsModule />);

    expect(await screen.findByText(en.shipments.feedback.requiresShipmentRead)).toBeInTheDocument();
    expect(calls).toBeGreaterThan(0);
    expect(document.querySelector('.dt__table tbody tr')).toBeNull();
    expect(screen.getByRole('button', { name: en.shipments.ratings.clearFilter })).toBeInTheDocument();
  });
});

describe('Low-rating support case shortcut', () => {
  async function rowActionLabels(shipment: Row) {
    const user = userEvent.setup();
    await waitFor(() => expect(chipIn(RATED_TWO)).not.toBeNull());
    await user.click(within(rowFor(shipment)!).getByRole('button', { name: /Row actions/i }));
    await waitFor(() => expect(document.querySelectorAll('.palette__item').length).toBeGreaterThan(0));
    return { user, labels: screen.getAllByRole('option').map((option) => option.textContent ?? '') };
  }

  it('opens the support case form pre-linked to a low-rated shipment', async () => {
    renderInRouter(<ShipmentsModule />);
    const { user, labels } = await rowActionLabels(RATED_TWO);
    expect(labels.some((label) => label.includes(en.shipments.ratings.openCase))).toBe(true);

    await user.click(screen.getByRole('option', { name: new RegExp(en.shipments.ratings.openCase) }));
    await waitFor(() => expect(router.history.location.pathname).toBe('/support/cases'));
    expect(readSupportCaseShipmentPrefill({ search: router.history.location.search })).toEqual({
      shipmentId: RATED_TWO.id,
      tracking: RATED_TWO.tracking_number,
      rating: 2,
    });
  });

  it('is not offered on a rating above two stars', async () => {
    renderInRouter(<ShipmentsModule />);
    const { labels } = await rowActionLabels(RATED_FOUR);
    expect(labels.some((label) => label.includes(en.shipments.ratings.openCase))).toBe(false);
  });

  it('is hidden when the caller cannot create support cases', async () => {
    renderInRouter(<ShipmentsModule />, {
      capabilities: ['shipments.read', 'shipments.write', 'support.read'],
    });
    const { labels } = await rowActionLabels(RATED_TWO);
    expect(labels.some((label) => label.includes(en.shipments.ratings.openCase))).toBe(false);
  });

  it.each(LOCALES)(
    'is offered from a low rating in the drawer Feedback tab ($region)',
    async ({ locale, catalog }) => {
      const user = userEvent.setup();
      feedbackRows = [feedback(RATED_TWO, 2, '2026-12-16T11:00:00Z')];
      renderInRouter(<FeedbackTab shipment={RATED_TWO} />, { locale });

      const button = await screen.findByTestId('feedback-open-support-case');
      expect(button).toHaveTextContent(catalog.shipments.ratings.openCase);
      await user.click(button);
      await waitFor(() => expect(router.history.location.pathname).toBe('/support/cases'));
      expect(readSupportCaseShipmentPrefill({ search: router.history.location.search })?.shipmentId).toBe(
        RATED_TWO.id,
      );
    },
  );

  it('is not offered in the Feedback tab without support case access or on a high rating', async () => {
    feedbackRows = [feedback(RATED_TWO, 2, '2026-12-16T11:00:00Z')];
    const view = renderInRouter(<FeedbackTab shipment={RATED_TWO} />, {
      capabilities: ['shipments.read', 'support.read'],
    });
    await screen.findByText('★★☆☆☆');
    expect(screen.queryByTestId('feedback-open-support-case')).toBeNull();
    view.unmount();

    feedbackRows = [feedback(RATED_FOUR, 4, '2026-12-16T10:00:00Z')];
    renderInRouter(<FeedbackTab shipment={RATED_FOUR} />);
    await screen.findByText('★★★★☆');
    expect(screen.queryByTestId('feedback-open-support-case')).toBeNull();
  });
});

describe('Support cases form opened from a low rating', () => {
  const href = supportCaseFollowUpHref({
    shipmentId: RATED_TWO.id,
    tracking: RATED_TWO.tracking_number,
    rating: 2,
  });

  beforeEach(() => {
    vi.stubEnv('VITE_USE_SEED', 'true');
    window.history.pushState(null, '', href);
  });
  afterEach(() => vi.unstubAllEnvs());

  it.each([
    { locale: 'en' as const, copy: enCases.supportCases.newCaseForm },
    { locale: 'ar' as const, copy: arCases.supportCases.newCaseForm },
  ])(
    'prefills the subject, names the shipment and links it on create ($locale)',
    async ({ locale, copy }) => {
      const user = userEvent.setup();
      const create = vi
        .spyOn(apiMod, 'create_support_case_v1')
        .mockResolvedValue({ ok: true, support_case_id: 'sc_2582' } as never);
      renderWithProviders(<SupportCasesModule />, { locale, capabilities: ['all'] });

      const subject = (await screen.findByTestId('support-new-subject')) as HTMLInputElement;
      const expectedSubject = copy.lowRatingSubject
        .replace('{rating}', '2')
        .replace('{max}', '5')
        .replace('{tracking}', RATED_TWO.tracking_number);
      expect(subject.value).toBe(expectedSubject);
      const note = screen.getByTestId('support-new-linked-shipment');
      expect(note).toHaveTextContent(copy.linkedShipment);
      expect(within(note).getByText(RATED_TWO.tracking_number).tagName).toBe('BDI');
      expect(note).not.toHaveTextContent(RATED_TWO.id);

      await user.click(screen.getByRole('button', { name: copy.createCase }));
      await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
      expect(create.mock.calls[0]![0]).toMatchObject({
        subject: expectedSubject,
        resource_type: 'shipment',
        resource_id: RATED_TWO.id,
      });
    },
  );

  it('does not open the form for a caller who cannot create cases', async () => {
    renderWithProviders(<SupportCasesModule />, { capabilities: ['support.read', 'shipments.read'] });
    // The form opens from the URL and capabilities, which are known on first render, so once
    // the loaded queue shows, a caller with create access would already see the form.
    await screen.findByTestId('support-queue');
    expect(screen.queryByTestId('support-new-subject')).toBeNull();
    expect(screen.queryByTestId('support-new-linked-shipment')).toBeNull();
  });
});

describe('support case follow-up link', () => {
  it('round-trips the shipment, tracking number and rating', () => {
    const link = supportCaseFollowUpHref({ shipmentId: 'shp_1', tracking: 'TRK 1/2', rating: 1 });
    expect(link.startsWith('/support/cases?')).toBe(true);
    expect(readSupportCaseShipmentPrefill({ search: link.slice(link.indexOf('?')) })).toEqual({
      shipmentId: 'shp_1',
      tracking: 'TRK 1/2',
      rating: 1,
    });
  });

  it('reads number-like values the router search serializer JSON-quotes', () => {
    const search = `?${new URLSearchParams({ new_case_shipment: '"9001"', new_case_tracking: '"123456"', new_case_rating: '"2"' })}`;
    expect(readSupportCaseShipmentPrefill({ search })).toEqual({
      shipmentId: '9001',
      tracking: '123456',
      rating: 2,
    });
  });

  it('drops an out-of-range rating and ignores links without a shipment', () => {
    expect(
      readSupportCaseShipmentPrefill({ search: '?new_case_shipment=shp_1&new_case_rating=9' })?.rating,
    ).toBeNull();
    expect(readSupportCaseShipmentPrefill({ search: '?new_case_tracking=TRK' })).toBeNull();
  });
});
