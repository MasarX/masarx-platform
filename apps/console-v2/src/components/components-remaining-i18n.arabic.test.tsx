// EN/AR localization coverage for the remaining shared Console V2 components (#302):
// CapacityGauge, CoverageHeatmap, ErrorBoundary, KvGrid, MaintenanceCalendar,
// MapLibreBackdrop, Modal, and TimelineLog.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import * as api from '@/lib/api';
import enCatalog from '@/lib/seed-raw/i18n/areas/en/components-remaining';
import arCatalog from '@/lib/seed-raw/i18n/areas/ar/components-remaining';
import { findUntranslated } from '@/test/helpers/untranslated';
import { renderWithProviders } from '@/test/render';
import { CapacityGauge } from './CapacityGauge';
import { CoverageHeatmap } from './CoverageHeatmap';
import { ErrorBoundary } from './ErrorBoundary';
import { KvGrid } from './KvGrid';
import { MaintenanceCalendar } from './MaintenanceCalendar';
import { MapLibreBackdrop } from './MapLibreBackdrop';
import { Modal } from './Modal';
import { TimelineLog, type TimelineEvent } from './TimelineLog';

type Tree = { [key: string]: string | Tree };

const WEEK_START = '2026-04-20T00:00:00Z';
const NOW = new Date('2026-04-26T15:00:00Z');
const OSM_ATTRIBUTION = '\u00a9 OpenStreetMap contributors';
const OSM_ATTRIBUTION_URL = 'https://www.openstreetmap.org/copyright';
const PRODUCTION_TILE_URL = '/map-tiles/openstreetmap/{z}/{x}/{y}.png';
const VALID_BOUNDS = { minLat: 24.62, maxLat: 24.81, minLng: 46.55, maxLng: 46.8 };
const INVALID_BOUNDS = { minLat: 95, maxLat: 100, minLng: 46.55, maxLng: 46.8 };

const CAPACITY_CASES = [
  ['en', 'Capacity', '42 of 140 used (30%)'],
  ['ar', 'السعة', 'المستخدم 42 من 140 (30%)'],
] as const;

const HEATMAP_CASES = [
  ['en', 'Coverage by day and hour', 'Mon', 'Tue 14:00 · 67% saturation'],
  ['ar', 'التغطية حسب اليوم والساعة', 'الاثنين', 'الثلاثاء 14:00 · تشبّع 67%'],
] as const;

const ERROR_CASES = [
  ['en', 'Something went wrong', 'An unexpected error occurred. The team has been notified.', 'Try again'],
  ['ar', 'حدث خطأ غير متوقع', 'حدث خطأ غير متوقع. تم إشعار الفريق المختص.', 'حاول مرة أخرى'],
] as const;

const KV_GRID_CASES = [
  ['en', 'Click to edit'],
  ['ar', 'انقر للتعديل'],
] as const;

const CALENDAR_CASES = [
  [
    'en',
    'Maintenance window schedule, 7 days by 24 hours',
    'Mon',
    'Wed 10:00',
    'Hub maintenance',
    'Hub maintenance, 09:00–11:00',
  ],
  [
    'ar',
    'جدول نوافذ الصيانة، 7 أيام في 24 ساعة',
    'الاثنين',
    'الأربعاء 10:00',
    'صيانة المركز',
    'صيانة المركز، 09:00–11:00',
  ],
] as const;

const MAP_CASES = [
  ['en', 'Map setup needed', 'Set a valid default map area before opening the map.'],
  ['ar', 'يلزم إعداد الخريطة', 'حدّد نطاق خريطة افتراضيًا صالحًا قبل فتح الخريطة.'],
] as const;

const MODAL_CASES = [
  ['en', 'Dialog'],
  ['ar', 'نافذة حوار'],
] as const;

const TIMELINE_EVENTS_AR: TimelineEvent[] = [
  {
    id: 'e1',
    at: '2026-04-26T13:00:00Z',
    type: 'invoice.sent',
    actor: 'منى',
    summary: 'تم إرسال الفاتورة إلى العميل',
    detail: <p>تفاصيل الفاتورة المرسلة</p>,
    tone: 'good',
  },
  {
    id: 'e2',
    at: '2026-04-25T17:30:00Z',
    type: 'message.received',
    summary: 'رد العميل على المحادثة',
    tone: 'neutral',
  },
  {
    id: 'e3',
    at: '2026-04-22T10:00:00Z',
    type: 'shipment.exception',
    summary: 'تنبيه عدم تطابق العنوان',
    tone: 'warn',
  },
  {
    id: 'e4',
    at: '2026-04-12T08:00:00Z',
    type: 'driver.assigned',
    summary: 'تم إسناد السائق',
    tone: 'neutral',
  },
];

function flatten(tree: Tree, prefix = ''): Map<string, string> {
  const out = new Map<string, string>();
  for (const [key, value] of Object.entries(tree)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (typeof value === 'string') out.set(path, value);
    else for (const [inner, text] of flatten(value, path)) out.set(inner, text);
  }
  return out;
}

function placeholders(text: string): string[] {
  return [...text.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort();
}

function ThrowError({ message }: { message: string }): never {
  throw new Error(message);
}

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.removeItem('console-v2.locale');
  document.documentElement.dir = 'ltr';
  document.documentElement.lang = 'en';
});

describe('Remaining Console V2 components catalog parity (#302)', () => {
  it('matches EN/AR keys, placeholders, and has zero English leakage in Arabic strings', () => {
    const en = flatten(enCatalog.componentsRemaining as Tree, 'componentsRemaining');
    const ar = flatten(arCatalog.componentsRemaining as Tree, 'componentsRemaining');

    expect([...ar.keys()].sort()).toEqual([...en.keys()].sort());
    for (const [key, enText] of en) {
      const arText = ar.get(key) ?? '';
      expect(placeholders(arText), key).toEqual(placeholders(enText));
      expect(arText, key).toMatch(/[؀-ۿ]/);
      const withoutPlaceholders = arText.replace(/\{(\w+)\}/g, '');
      expect(withoutPlaceholders, key).not.toMatch(/[A-Za-z]{2,}/);
    }
  });
});

describe('CapacityGauge EN/AR localization', () => {
  it.each(CAPACITY_CASES)(
    '%s renders localized aria-label and aria-valuetext',
    (locale, label, valueText) => {
      const { container } = renderWithProviders(<CapacityGauge used={42} total={140} />, { locale });
      const bar = screen.getByRole('progressbar', { name: label });
      expect(bar).toHaveAttribute('aria-valuetext', valueText);
      if (locale === 'ar') {
        expect(document.documentElement.dir).toBe('rtl');
        expect(findUntranslated(container)).toEqual([]);
      }
    },
  );
});

describe('CoverageHeatmap EN/AR localization', () => {
  it.each(HEATMAP_CASES)(
    '%s renders localized grid label, weekday axis, and cell saturation',
    (locale, gridLabel, monday, cellLabel) => {
      const { container } = renderWithProviders(
        <CoverageHeatmap cells={[{ dayIndex: 1, hourIndex: 14, intensity: 0.67 }]} />,
        { locale },
      );
      expect(screen.getByRole('grid', { name: gridLabel })).toBeInTheDocument();
      expect(screen.getByText(monday)).toBeInTheDocument();
      expect(screen.getByLabelText(cellLabel)).toBeInTheDocument();
      if (locale === 'ar') expect(findUntranslated(container)).toEqual([]);
    },
  );
});

describe('ErrorBoundary EN/AR localization', () => {
  it.each(ERROR_CASES)(
    '%s renders localized fallback inside I18nProvider',
    (locale, title, fallbackMessage, tryAgain) => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const { container } = renderWithProviders(
        <ErrorBoundary>
          <ThrowError message="" />
        </ErrorBoundary>,
        { locale },
      );
      expect(screen.getByText(title)).toBeInTheDocument();
      expect(screen.getByText(fallbackMessage)).toBeInTheDocument();
      expect(screen.getByRole('button', { name: tryAgain })).toBeInTheDocument();
      if (locale === 'ar') expect(findUntranslated(container)).toEqual([]);
    },
  );

  it('isolates opaque error references in <bdi>, hides raw messages, and sets RTL outside I18nProvider in Arabic', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    localStorage.setItem('console-v2.locale', 'ar');
    function ThrowWithRef(): never {
      throw Object.assign(new Error('raw secret details Bearer xyz'), { correlation_id: 'ERR_SYNC_503' });
    }
    const { container } = render(
      <ErrorBoundary>
        <ThrowWithRef />
      </ErrorBoundary>,
    );
    const alert = screen.getByRole('alert');
    expect(alert).toHaveAttribute('dir', 'rtl');
    expect(alert).toHaveAttribute('lang', 'ar');
    expect(screen.getByText('حدث خطأ غير متوقع')).toBeInTheDocument();
    expect(screen.getByText('حدث خطأ غير متوقع. تم إشعار الفريق المختص.')).toBeInTheDocument();
    expect(screen.getByText('ERR_SYNC_503').tagName).toBe('BDI');
    expect(alert.textContent).not.toContain('raw secret details');
    expect(screen.getByRole('button', { name: 'حاول مرة أخرى' })).toBeInTheDocument();
    expect(findUntranslated(container)).toEqual([]);
  });
});

describe('KvGrid EN/AR localization', () => {
  it.each(KV_GRID_CASES)('%s renders localized click-to-edit tooltip', (locale, tooltip) => {
    const rows = [{ key: 'name', label: 'الاسم', value: 'مركز الرياض' }];
    const { container } = renderWithProviders(<KvGrid rows={rows} onEdit={vi.fn()} />, { locale });
    expect(screen.getByTitle(tooltip)).toBeInTheDocument();
    if (locale === 'ar') expect(findUntranslated(container)).toEqual([]);
  });
});

describe('MaintenanceCalendar EN/AR localization', () => {
  it.each(CALENDAR_CASES)(
    '%s renders localized grid label, weekdays, and window aria-label',
    (locale, gridLabel, monday, wednesdayCell, winTitle, winAria) => {
      const windows = [
        {
          id: 'w1',
          title: winTitle,
          start: '2026-04-21T09:00:00Z',
          end: '2026-04-21T11:00:00Z',
          tone: 'warn' as const,
        },
      ];
      const { container } = renderWithProviders(
        <MaintenanceCalendar windows={windows} weekStart={WEEK_START} />,
        { locale },
      );
      expect(screen.getByRole('grid', { name: gridLabel })).toBeInTheDocument();
      expect(screen.getByText(monday)).toBeInTheDocument();
      expect(screen.getByLabelText(wednesdayCell)).toBeInTheDocument();
      expect(screen.getByRole('button', { name: winAria })).toBeInTheDocument();
      if (locale === 'ar') expect(findUntranslated(container)).toEqual([]);
    },
  );
});

describe('MapLibreBackdrop EN/AR localization', () => {
  it.each(MAP_CASES)('%s renders localized setup banner for invalid bounds', (locale, heading, guidance) => {
    const { container } = renderWithProviders(
      <MapLibreBackdrop
        bounds={INVALID_BOUNDS}
        width={1000}
        height={600}
        tileUrlTemplate={PRODUCTION_TILE_URL}
        allowedTileHosts={['same-origin']}
        usageTier="production_cached"
        cacheRequired
        sameOriginProxyAllowed
        attributionLabel={OSM_ATTRIBUTION}
        attributionUrl={OSM_ATTRIBUTION_URL}
      />,
      { locale },
    );
    expect(screen.getByText(heading)).toBeInTheDocument();
    expect(screen.getByText(guidance)).toBeInTheDocument();
    if (locale === 'ar') expect(findUntranslated(container)).toEqual([]);
  });

  it('renders localized proprietary provider warning in Arabic', () => {
    const { container } = renderWithProviders(
      <MapLibreBackdrop
        bounds={VALID_BOUNDS}
        width={1000}
        height={600}
        tileUrlTemplate="https://api.mapbox.com/styles/v1/vendor/{z}/{x}/{y}.png"
        allowedTileHosts={['api.mapbox.com']}
        usageTier="vendor"
        attributionLabel={OSM_ATTRIBUTION}
        attributionUrl={OSM_ATTRIBUTION_URL}
      />,
      { locale: 'ar' },
    );
    expect(screen.getByText('يلزم إعداد الخريطة')).toBeInTheDocument();
    expect(
      screen.getByText('استخدم مزوّد خرائط مجانيًا ومفتوحًا ومعتمدًا قبل فتح هذه الخريطة.'),
    ).toBeInTheDocument();
    expect(findUntranslated(container)).toEqual([]);
  });
});

describe('Modal EN/AR localization', () => {
  it.each(MODAL_CASES)(
    '%s renders localized fallback title and description when untitled',
    (locale, fallback) => {
      renderWithProviders(
        <Modal open onClose={vi.fn()}>
          <p>محتوى النافذة</p>
        </Modal>,
        { locale },
      );
      expect(screen.getByRole('dialog', { name: fallback })).toBeInTheDocument();
      if (locale === 'ar') expect(findUntranslated(document.body)).toEqual([]);
    },
  );
});

describe('TimelineLog EN/AR localization', () => {
  it('renders Arabic bucket labels, isolated event type codes, and localized detail region', async () => {
    const user = userEvent.setup();
    const { container } = renderWithProviders(<TimelineLog events={TIMELINE_EVENTS_AR} now={NOW} />, {
      locale: 'ar',
    });

    await waitFor(() => {
      expect(screen.getByText('اليوم')).toBeInTheDocument();
    });
    expect(screen.getByText('أمس')).toBeInTheDocument();
    expect(screen.getByText('هذا الأسبوع')).toBeInTheDocument();
    expect(screen.getByText('سابقًا')).toBeInTheDocument();

    const row = screen.getByRole('button', { expanded: false, name: /تم إرسال الفاتورة/ });
    await user.click(row);
    expect(screen.getByRole('region', { name: 'تفاصيل invoice.sent' })).toBeInTheDocument();
    expect(findUntranslated(container, ['invoice.sent'])).toEqual([]);
  });

  it('renders Arabic missing-policy alert when timeline labels are unconfigured', async () => {
    vi.spyOn(api, 'resolveSettings').mockResolvedValueOnce({ value: {} } as never);
    const { container } = renderWithProviders(<TimelineLog events={TIMELINE_EVENTS_AR} now={NOW} />, {
      locale: 'ar',
    });

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('تسميات الخط الزمني غير مهيأة.');
    });
    expect(findUntranslated(container)).toEqual([]);
  });
});
