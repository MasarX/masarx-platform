// shipment-delivery-feedback.test.tsx — #408: operators read the recipient's post-delivery
// rating in the shipment drawer (EN and AR), with loading, empty, denied and error states,
// and the driver performance tab formats the projected customer rating in the UI language.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { screen, within } from '@testing-library/react';
import { renderWithProviders } from '@/test/render';
import * as ds from '@/lib/data-source';
import en from '@/lib/seed-raw/i18n/areas/en/shipments';
import ar from '@/lib/seed-raw/i18n/areas/ar/shipments';
import { FeedbackTab } from '../shipment-feedback-tab';
import { ShipmentContextPanel } from '../shipments';
import { PerformanceTab } from '../fleet/drivers';

const SHIPMENT_ID = 'shp_feedback_408';
const SUBMITTED_AT = '2026-12-16T14:30:00Z';
const REAL_LIST = ds.ui_list_resource_v1;
const REAL_GET = ds.ui_get_resource_v1;

const FEEDBACK_ROW = {
  id: 'fb_408',
  organization_id: 'org_rashed',
  client_id: 'cli_1',
  shipment_id: SHIPMENT_ID,
  driver_user_id: 'usr_dr_khalid',
  channel: 'web',
  rating: 4,
  comment: '  Friendly driver, right on time.  ',
  submitted_at: SUBMITTED_AT,
  created_at: SUBMITTED_AT,
};

function mockFeedbackRows(rows: Array<Record<string, unknown>> | { reject: unknown }) {
  return vi.spyOn(ds, 'ui_list_resource_v1').mockImplementation(async (resource, opts) => {
    if (resource !== 'feedback_events') return REAL_LIST(resource, opts);
    if (!Array.isArray(rows)) throw rows.reject;
    return { rows: rows as never[], total: rows.length, page: 0, page_size: 1 };
  });
}

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.removeItem('console-v2.locale');
});

const LOCALES = [
  { locale: 'en', region: 'en-US', catalog: en },
  { locale: 'ar', region: 'ar-EG', catalog: ar },
] as const;

describe.each(LOCALES)('shipment drawer Feedback tab ($region)', ({ locale, region, catalog }) => {
  const copy = catalog.shipments.feedback;
  const num = (value: number) => new Intl.NumberFormat(region).format(value);

  it('shows the submitted rating, trimmed comment, time and source', async () => {
    vi.spyOn(navigator, 'languages', 'get').mockReturnValue([region]);
    const list = mockFeedbackRows([FEEDBACK_ROW]);
    const { container } = renderWithProviders(<FeedbackTab shipment={{ id: SHIPMENT_ID }} />, { locale });

    const ratingText = copy.ratingValue.replace('{rating}', num(4)).replace('{max}', num(5));
    const rating = await screen.findByText(ratingText);
    expect(rating.tagName).toBe('BDI');
    expect(list).toHaveBeenCalledWith('feedback_events', {
      filter: { shipment_id: SHIPMENT_ID },
      sort: { key: 'submitted_at', dir: 'desc' },
      page_size: 1,
    });
    const stars = container.querySelector('.feedback-rating [aria-hidden="true"]');
    expect(stars?.textContent).toBe('★★★★☆');
    expect(screen.getByText(copy.rating)).toBeInTheDocument();

    const comment = screen.getByText('Friendly driver, right on time.');
    expect(comment.tagName).toBe('BDI');

    const submittedRow = screen.getByText(copy.submitted).closest<HTMLElement>('.kvgrid__row');
    expect(submittedRow).not.toBeNull();
    const time = within(submittedRow!).getByText((_, el) => el?.tagName === 'BDI');
    expect(time.textContent).toContain(new Intl.NumberFormat(region, { useGrouping: false }).format(2026));
    expect(time.textContent).not.toContain('T14:30');

    expect(screen.getByText(copy.channelWeb)).toBeInTheDocument();
    expect(container.textContent).not.toMatch(/shipments\.feedback\.|feedback_events|usr_dr_|fb_408/);
  });

  it('says when the recipient left no comment', async () => {
    mockFeedbackRows([{ ...FEEDBACK_ROW, comment: '   ' }]);
    renderWithProviders(<FeedbackTab shipment={{ id: SHIPMENT_ID }} />, { locale });
    expect(await screen.findByText(copy.noComment)).toBeInTheDocument();
  });

  it('shows the empty state when the shipment has no rating', async () => {
    mockFeedbackRows([]);
    const { container } = renderWithProviders(<FeedbackTab shipment={{ id: SHIPMENT_ID }} />, { locale });
    expect(await screen.findByText(copy.none)).toBeInTheDocument();
    expect(screen.getByText(copy.noneHint)).toBeInTheDocument();
    expect(container.textContent).not.toMatch(/shipments\.feedback\./);
  });

  it('treats a row without a whole 1-5 star rating as no rating', async () => {
    mockFeedbackRows([
      { ...FEEDBACK_ROW, rating: null },
      { ...FEEDBACK_ROW, id: 'fb_bad', rating: 7 },
    ]);
    renderWithProviders(<FeedbackTab shipment={{ id: SHIPMENT_ID }} />, { locale });
    expect(await screen.findByText(copy.none)).toBeInTheDocument();
  });

  it('explains a missing read permission without the server message', async () => {
    const denied = Object.assign(new Error('Capability denied: shipments.read'), {
      code: 'capability_denied',
    });
    mockFeedbackRows({ reject: denied });
    const { container } = renderWithProviders(<FeedbackTab shipment={{ id: SHIPMENT_ID }} />, { locale });
    expect(await screen.findByText(copy.requiresShipmentRead)).toBeInTheDocument();
    expect(container.textContent).not.toContain('Capability denied');
  });

  it('offers Retry when the read fails, without the raw error', async () => {
    // postgrest-js rejects with a plain { message, code, details, hint } object.
    mockFeedbackRows({
      reject: { message: 'relation "feedback_events" timed out', code: '57014', details: null, hint: null },
    });
    const { container } = renderWithProviders(<FeedbackTab shipment={{ id: SHIPMENT_ID }} />, { locale });
    const alert = await screen.findByRole('alert');
    expect(within(alert).getByText(copy.unavailable)).toBeInTheDocument();
    expect(within(alert).getByRole('button')).toBeInTheDocument();
    expect(container.textContent).not.toMatch(/timed out|57014|feedback_events/);
  });

  it('is a tab of the shared shipment drawer', async () => {
    vi.spyOn(navigator, 'languages', 'get').mockReturnValue([region]);
    mockFeedbackRows([FEEDBACK_ROW]);
    vi.spyOn(ds, 'ui_get_resource_v1').mockImplementation(async (resource, id) => {
      if (resource !== 'shipments') return REAL_GET(resource, id);
      return {
        id: SHIPMENT_ID,
        tracking_number: 'SHP-408',
        status: 'delivered',
        service_type: 'standard',
      } as never;
    });
    renderWithProviders(<ShipmentContextPanel shipmentId={SHIPMENT_ID} initialTab="feedback" />, {
      locale,
      capabilities: ['all'],
    });
    const tab = await screen.findByRole('tab', { name: catalog.shipments.drawer.feedback });
    expect(tab).toHaveAttribute('aria-selected', 'true');
    expect(
      await screen.findByText(copy.ratingValue.replace('{rating}', num(4)).replace('{max}', num(5))),
    ).toBeInTheDocument();
  });
});

describe('seed fixtures', () => {
  it('rate delivered seed shipments once each with whole stars', () => {
    const data = ds.RESOURCE_DATA() as Record<string, Array<Record<string, unknown>>>;
    const rows = data.feedback_events ?? [];
    expect(rows.length).toBeGreaterThan(0);
    const shipments = new Map((data.shipments ?? []).map((row) => [row.id, row]));
    expect(new Set(rows.map((row) => row.shipment_id)).size).toBe(rows.length);
    for (const row of rows) {
      expect(shipments.get(row.shipment_id)?.status).toBe('delivered');
      expect(Number.isInteger(row.rating) && (row.rating as number) >= 1 && (row.rating as number) <= 5).toBe(
        true,
      );
      expect(row.channel).toBe('web');
    }
  });
});

describe('driver customer rating', () => {
  it.each([
    ['en', 'en-US'],
    ['ar', 'ar-EG'],
  ] as const)('formats the projected rating with one decimal in %s', (locale, region) => {
    vi.spyOn(navigator, 'languages', 'get').mockReturnValue([region]);
    renderWithProviders(
      <PerformanceTab
        driver={
          {
            id: 'drvp_408',
            user_id: 'usr_408',
            organization_id: 'org_rashed',
            name: 'Driver',
            customer_rating: 4,
          } as never
        }
        kpiThresholds={
          { on_time_pct_good: 0.95, on_time_pct_warn: 0.9, rating_good: 4.5, rating_warn: 4 } as never
        }
      />,
      { locale },
    );
    const expected = new Intl.NumberFormat(region, {
      minimumFractionDigits: 1,
      maximumFractionDigits: 1,
    }).format(4);
    const values = [...document.querySelectorAll('.kpi__value')].map((el) => el.textContent);
    expect(values).toContain(expected);
  });
});
