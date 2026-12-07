// EN/AR localization coverage for OpsScannerPanel, MessageThread, expiryDescriptor,
// HoursOfServiceMeter, and ExpiryChip (#302).
import { afterEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import * as api from '@/lib/api';
import { fill } from '@/lib/i18n';
import enShell from '@/lib/seed-raw/i18n/areas/en/shell';
import arShell from '@/lib/seed-raw/i18n/areas/ar/shell';
import { findUntranslated } from '@/test/helpers/untranslated';
import { renderWithProviders } from '@/test/render';
import { ExpiryChip } from './ExpiryChip';
import { computeExpiryDescriptor } from './expiryDescriptor';
import { HoursOfServiceMeter, type DutySegment } from './HoursOfServiceMeter';
import { MessageThread, type ThreadMessage } from './MessageThread';
import { OpsScannerPanel, type OpsScannerCandidate } from './OpsScannerPanel';

type Tree = { [key: string]: string | Tree };

const NOW = new Date('2026-04-26T12:00:00Z');
const DAY_MS = 86_400_000;
const SECTIONS = ['scanner', 'messageThread', 'expiry', 'hos'] as const;

const atDays = (days: number) => new Date(NOW.getTime() + days * DAY_MS).toISOString();

const HOS_SEGMENTS: DutySegment[] = [
  { type: 'driving', durationMinutes: 240 },
  { type: 'on_duty', durationMinutes: 60 },
  { type: 'off_duty', durationMinutes: 30 },
  { type: 'sleeper', durationMinutes: 90 },
];

const AR_MESSAGES: ThreadMessage[] = [
  {
    id: 'm1',
    at: '2026-04-26T09:00:00Z',
    author: { id: 'op-1', name: 'سارة المشغّلة', role: 'operator' },
    body: 'مرحبًا، شحنتك في الطريق.',
  },
  {
    id: 'm2',
    at: '2026-04-26T09:02:00Z',
    author: { id: 'cu-1', name: 'أحمد العميل', role: 'customer' },
    body: 'شكرًا، متى تصل؟',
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

function lookup(tree: unknown, path: string): string | undefined {
  const value = path
    .split('.')
    .reduce<unknown>((node, part) => (node as Record<string, unknown> | undefined)?.[part], tree);
  return typeof value === 'string' ? value : undefined;
}

const arT = (path: string, fallback?: string) => lookup(arShell, path) ?? fallback ?? path;

const arTCount = (path: string, count: number) => {
  const category = new Intl.PluralRules('ar').select(count);
  const formatted = new Intl.NumberFormat('ar').format(count);
  return fill(arT(`${path}.${category}`, arT(`${path}.other`)), { count: formatted });
};

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.removeItem('console-v2.locale');
});

describe('Console V2 component catalog parity (#302)', () => {
  it('matches EN/AR keys, placeholders, and has zero English leakage in Arabic strings', () => {
    for (const section of SECTIONS) {
      const en = flatten(enShell.shell[section] as Tree, `shell.${section}`);
      const ar = flatten(arShell.shell[section] as Tree, `shell.${section}`);

      expect([...ar.keys()].sort(), section).toEqual([...en.keys()].sort());
      for (const [key, enText] of en) {
        const arText = ar.get(key) ?? '';
        expect(placeholders(arText), key).toEqual(placeholders(enText));
        expect(arText, key).toMatch(/[؀-ۿ]/);
        const withoutPlaceholders = arText.replace(/\{(\w+)\}/g, '');
        expect(withoutPlaceholders, key).not.toMatch(/[A-Za-z]{2,}/);
      }
    }
  });
});

describe('OpsScannerPanel EN/AR localization', () => {
  it.each([
    ['en', 'Ops scanner', 'Universal scan intake', 'Ready', 'Scan code', 'Ready for scan intake.', 'Scan'],
    ['ar', 'ماسح العمليات', 'استقبال المسح الموحّد', 'جاهز', 'رمز المسح', 'جاهز لاستقبال المسح.', 'مسح'],
  ] as const)('%s renders localized default chrome', (locale, title, context, status, label, hint, btn) => {
    const view = renderWithProviders(<OpsScannerPanel candidates={[]} onCommit={vi.fn()} />, { locale });
    expect(screen.getByText(title)).toBeInTheDocument();
    expect(screen.getByText(context)).toBeInTheDocument();
    expect(screen.getByText(status)).toBeInTheDocument();
    expect(screen.getByLabelText(label)).toBeInTheDocument();
    expect(screen.getByText(hint)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: btn })).toBeInTheDocument();
    if (locale === 'ar') expect(findUntranslated(view.container)).toEqual([]);
  });

  it('renders matched, ambiguous, no-match, and locked states in Arabic', async () => {
    const user = userEvent.setup();
    const candidates: OpsScannerCandidate[] = [
      {
        id: 'shipment-1',
        kind: 'shipment',
        label: 'SHP-1001',
        barcodes: ['SHP-1001', 'DUP-01'],
        actionLabel: 'تسجيل مسح التحميل',
        actionDescription: 'مسح تحميل المسار',
      },
      {
        id: 'basket-1',
        kind: 'basket',
        label: 'BSK-2002',
        barcodes: ['DUP-01'],
        actionLabel: 'فتح السلة',
      },
    ];
    const onCommit = vi.fn().mockResolvedValue(undefined);
    const { container, unmount } = renderWithProviders(
      <OpsScannerPanel
        candidates={candidates}
        onCommit={onCommit}
        onOpenCandidate={vi.fn()}
        onNoMatchCommit={vi.fn()}
      />,
      { locale: 'ar', capabilities: ['all'] },
    );

    const input = screen.getByTestId('ops-scanner-input');
    await user.type(input, 'SHP-1001');
    expect(screen.getByRole('button', { name: 'فتح سياق شحنة SHP-1001' })).toBeInTheDocument();
    expect(findUntranslated(container, ['SHP-1001'])).toEqual([]);

    await user.click(screen.getByRole('button', { name: 'تسجيل مسح التحميل' }));
    expect(await screen.findByText('تم تسجيل شحنة')).toBeInTheDocument();
    expect(findUntranslated(container)).toEqual([]);

    await user.type(input, 'DUP-01');
    expect(screen.getByText('مطابقتان')).toBeInTheDocument();
    expect(findUntranslated(container, ['SHP-1001', 'BSK-2002', 'DUP-01'])).toEqual([]);

    await user.clear(input);
    await user.type(input, 'NONE-99');
    expect(screen.getByText('لا توجد مطابقة')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'تسجيل مسح غير متوقع' })).toBeInTheDocument();
    expect(findUntranslated(container, ['NONE-99'])).toEqual([]);
    unmount();

    const lockedView = renderWithProviders(
      <OpsScannerPanel candidates={candidates} disabled onCommit={onCommit} />,
      { locale: 'ar' },
    );
    expect(screen.getByText('مقفول')).toBeInTheDocument();
    expect(findUntranslated(lockedView.container)).toEqual([]);
  });
});

describe('MessageThread EN/AR localization', () => {
  it.each([
    [
      'en',
      'Conversation',
      'Send message',
      'Type a message…',
      '⌘⏎ to send',
      'Send',
      'Unable to send message.',
    ],
    ['ar', 'المحادثة', 'إرسال رسالة', 'اكتب رسالة…', '⌘⏎ للإرسال', 'إرسال', 'تعذّر إرسال الرسالة.'],
  ] as const)(
    '%s renders localized labels, shortcut hint, and fallback error',
    async (locale, logLabel, fieldLabel, placeholder, hint, sendLabel, fallbackError) => {
      const user = userEvent.setup();
      const onSubmit = vi.fn().mockRejectedValue('network');
      const { container } = renderWithProviders(
        <MessageThread messages={AR_MESSAGES} composer={{ onSubmit }} />,
        { locale, capabilities: ['all'] },
      );

      expect(screen.getByRole('log', { name: logLabel })).toBeInTheDocument();
      const textarea = screen.getByLabelText(fieldLabel);
      expect(textarea).toHaveAttribute('placeholder', placeholder);
      expect(screen.getByText(hint)).toBeInTheDocument();

      await user.type(textarea, 'رسالة تجريبية');
      await user.click(screen.getByRole('button', { name: sendLabel }));
      expect(await screen.findByText(fallbackError)).toBeInTheDocument();

      if (locale === 'ar') expect(findUntranslated(container)).toEqual([]);
    },
  );
});

describe('expiryDescriptor and ExpiryChip EN/AR localization', () => {
  it('keeps default English computeExpiryDescriptor behavior and supports Arabic catalogs', () => {
    const thresholds = { warn: 30, danger: 7 };
    expect(computeExpiryDescriptor(null, thresholds, NOW)).toEqual({ kind: 'neutral', label: 'No expiry' });
    expect(computeExpiryDescriptor('invalid', thresholds, NOW)).toEqual({
      kind: 'neutral',
      label: 'Invalid date',
    });
    expect(computeExpiryDescriptor(atDays(0), thresholds, NOW)).toEqual({
      kind: 'danger',
      label: 'Expires today',
    });
    expect(computeExpiryDescriptor(atDays(5), thresholds, NOW)).toEqual({
      kind: 'danger',
      label: 'Expires in 5 days',
    });
    expect(computeExpiryDescriptor(atDays(90), thresholds, NOW)).toEqual({
      kind: 'neutral',
      label: '90 days left',
    });

    const ar = { t: arT, tCount: arTCount };
    expect(computeExpiryDescriptor(null, thresholds, NOW, ar)).toEqual({
      kind: 'neutral',
      label: 'بلا انتهاء صلاحية',
    });
    expect(computeExpiryDescriptor('invalid', thresholds, NOW, ar)).toEqual({
      kind: 'neutral',
      label: 'تاريخ غير صالح',
    });
    expect(computeExpiryDescriptor(atDays(0), thresholds, NOW, ar)).toEqual({
      kind: 'danger',
      label: 'ينتهي اليوم',
    });
    expect(computeExpiryDescriptor(atDays(1), thresholds, NOW, ar)).toEqual({
      kind: 'danger',
      label: 'ينتهي خلال يوم واحد',
    });
    expect(computeExpiryDescriptor(atDays(2), thresholds, NOW, ar)).toEqual({
      kind: 'danger',
      label: 'ينتهي خلال يومين',
    });
    expect(computeExpiryDescriptor(atDays(5), thresholds, NOW, ar)).toEqual({
      kind: 'danger',
      label: 'ينتهي خلال 5 أيام',
    });
    expect(computeExpiryDescriptor(atDays(20), thresholds, NOW, ar)).toEqual({
      kind: 'warn',
      label: 'ينتهي خلال 20 يومًا',
    });
    expect(computeExpiryDescriptor(atDays(90), thresholds, NOW, ar)).toEqual({
      kind: 'neutral',
      label: 'يتبقى 90 يومًا',
    });
  });

  it('renders ExpiryChip in Arabic across thresholds and missing policy', async () => {
    const thresholds = { warn: 30, danger: 7 };
    const fiveDays = atDays(5);
    const { container, unmount } = renderWithProviders(
      <ExpiryChip expiresAt={fiveDays} thresholds={thresholds} prefix="الرخصة" now={NOW} />,
      { locale: 'ar' },
    );
    expect(screen.getByText('الرخصة · ينتهي خلال 5 أيام')).toBeInTheDocument();
    expect(findUntranslated(container)).toEqual([]);
    unmount();

    vi.spyOn(api, 'resolveSettings').mockResolvedValueOnce({ value: {} } as never);
    const missing = renderWithProviders(<ExpiryChip expiresAt={fiveDays} now={NOW} />, { locale: 'ar' });
    await waitFor(() => {
      const chip = screen.getByText('سياسة انتهاء الصلاحية غير مهيأة');
      expect(chip).toHaveAttribute(
        'title',
        'الإعداد ui_presentation_policy.expiry_thresholds غير موجود لهذا النطاق',
      );
    });
    expect(findUntranslated(missing.container, ['ui_presentation_policy.expiry_thresholds'])).toEqual([]);
  });
});

describe('HoursOfServiceMeter EN/AR localization', () => {
  it('renders English duty labels, localized durations, and accessible summary', () => {
    renderWithProviders(
      <HoursOfServiceMeter segments={HOS_SEGMENTS} limits={{ driving: 660, on_duty: 840 }} warnPct={80} />,
      { locale: 'en' },
    );
    expect(screen.getByLabelText('Driving, 4h')).toBeInTheDocument();
    expect(screen.getByLabelText('Sleeper, 1h 30m')).toBeInTheDocument();
    expect(screen.getByRole('group')).toHaveAttribute(
      'aria-label',
      'Duty totals — driving 4h of 11h, on-duty 5h of 14h',
    );
  });

  it('renders Arabic duty labels, durations, legend, and summary with zero English leakage', () => {
    const { container } = renderWithProviders(
      <HoursOfServiceMeter segments={HOS_SEGMENTS} limits={{ driving: 660, on_duty: 840 }} warnPct={80} />,
      { locale: 'ar' },
    );
    expect(screen.getByLabelText('قيادة، 4 س')).toBeInTheDocument();
    expect(screen.getByLabelText('في الخدمة، 1 س')).toBeInTheDocument();
    expect(screen.getByLabelText('خارج الخدمة، 30 د')).toBeInTheDocument();
    expect(screen.getByLabelText('استراحة نوم، 1 س 30 د')).toBeInTheDocument();
    expect(screen.getByText('القيادة')).toBeInTheDocument();
    expect(screen.getByRole('group')).toHaveAttribute(
      'aria-label',
      'إجمالي ساعات الخدمة — القيادة 4 س من 11 س، في الخدمة 5 س من 14 س',
    );
    expect(findUntranslated(container)).toEqual([]);
  });
});
