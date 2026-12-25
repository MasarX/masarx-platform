// EN/AR localization coverage for insights audit, reporting, _components, and _shared (#302).
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import * as api from '@/lib/api';
import { fill } from '@/lib/i18n';
import { getConsoleCatalog, translateCatalog, type Translate } from '@/lib/i18n-catalog';
import enInsights from '@/lib/seed-raw/i18n/areas/en/insights-audit-reporting';
import arInsights from '@/lib/seed-raw/i18n/areas/ar/insights-audit-reporting';
import { findUntranslated } from '@/test/helpers/untranslated';
import { renderWithProviders } from '@/test/render';
import { AuditModule } from './audit';
import { ReportingModule } from './reporting';
import { CurlBlock, RangeChips, ScopeChips } from './_components';
import { getRangeOptions, getScopeOptions } from './_shared';

type Tree = { [key: string]: string | Tree };

const SECTIONS = ['insightsCommon', 'insightsAudit', 'insightsReporting'] as const;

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

function stripPlaceholders(text: string): string {
  return text.replace(/\{[A-Za-z0-9_]+\}/g, '');
}

const arT: Translate = (path, fallback) => translateCatalog(getConsoleCatalog('ar'), path, fallback);

function arTCount(path: string, count: number): string {
  const category = new Intl.PluralRules('ar').select(count);
  const formatted = new Intl.NumberFormat('ar').format(count);
  return fill(arT(`${path}.${category}`, arT(`${path}.other`)), { count: formatted });
}

function enTCount(path: string, count: number): string {
  const category = new Intl.PluralRules('en').select(count);
  const formatted = new Intl.NumberFormat('en').format(count);
  const enT: Translate = (p, fb) => translateCatalog(getConsoleCatalog('en'), p, fb);
  return fill(enT(`${path}.${category}`, enT(`${path}.other`)), { count: formatted });
}

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});

describe('Insights audit/reporting catalog parity (#302)', () => {
  it('matches EN/AR keys, sorted placeholders, and has zero Latin leakage in Arabic values', () => {
    for (const section of SECTIONS) {
      const en = flatten(enInsights[section] as Tree, section);
      const ar = flatten(arInsights[section] as Tree, section);

      expect([...ar.keys()].sort(), section).toEqual([...en.keys()].sort());
      for (const [key, enValue] of en) {
        const arValue = ar.get(key) ?? '';
        expect(placeholders(arValue), key).toEqual(placeholders(enValue));
        expect(arValue, key).toMatch(/[؀-ۿ]/);
        expect(stripPlaceholders(arValue), key).not.toMatch(/[A-Za-z]{2,}/);
      }
    }
  });

  it('supports CLDR plural categories for stale KPI counts in English and Arabic', () => {
    expect(enTCount('insightsReporting.pills.staleCount', 0)).toBe('0 stale');
    expect(enTCount('insightsReporting.pills.staleCount', 1)).toBe('1 stale');
    expect(enTCount('insightsReporting.pills.staleCount', 3)).toBe('3 stale');

    expect(arTCount('insightsReporting.pills.staleCount', 0)).toBe('لا توجد مؤشرات قديمة');
    expect(arTCount('insightsReporting.pills.staleCount', 1)).toBe('مؤشر قديم واحد');
    expect(arTCount('insightsReporting.pills.staleCount', 2)).toBe('مؤشران قديمان');
    expect(arTCount('insightsReporting.pills.staleCount', 3)).toBe('3 مؤشرات قديمة');
    expect(arTCount('insightsReporting.pills.staleCount', 11)).toBe('11 مؤشرًا قديمًا');
    expect(arTCount('insightsReporting.pills.staleCount', 100)).toBe('100 مؤشر قديم');
  });
});

describe('_shared EN/AR option helpers (#302)', () => {
  it('returns English labels by default and Arabic labels when given the Arabic translator', () => {
    const enScopes = getScopeOptions();
    expect(enScopes.find((o) => o.key === 'all')?.label).toBe('All');
    expect(enScopes.find((o) => o.key === 'tenant')?.label).toBe('Tenant');
    expect(enScopes.find((o) => o.key === 'client')?.label).toBe('Client');

    const arScopes = getScopeOptions(arT);
    expect(arScopes.find((o) => o.key === 'all')?.label).toBe('الكل');
    expect(arScopes.find((o) => o.key === 'global')?.label).toBe('عام');
    expect(arScopes.find((o) => o.key === 'tenant')?.label).toBe('مؤسسة');
    expect(arScopes.find((o) => o.key === 'client')?.label).toBe('عميل');

    const enRanges = getRangeOptions();
    expect(enRanges.map((o) => o.label)).toEqual(['5m', '1h', '24h', '7d', 'All']);

    const arRanges = getRangeOptions(arT);
    expect(arRanges.map((o) => o.label)).toEqual(['5 د', '1 س', '24 س', '7 أ', 'الكل']);
  });
});

describe('_components EN/AR rendering (#302)', () => {
  it('renders RangeChips in English and Arabic without untranslated copy', () => {
    const enView = renderWithProviders(<RangeChips value="24h" onChange={() => {}} />, { locale: 'en' });
    expect(screen.getByRole('group', { name: 'Time range' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '24h' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'All' })).toBeInTheDocument();
    enView.unmount();

    const arView = renderWithProviders(<RangeChips value="24h" onChange={() => {}} />, { locale: 'ar' });
    expect(screen.getByRole('group', { name: 'النطاق الزمني' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '24 س' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'الكل' })).toBeInTheDocument();
    expect(findUntranslated(arView.container)).toEqual([]);
  });

  it('renders ScopeChips in English and Arabic without untranslated copy', async () => {
    const enView = renderWithProviders(<ScopeChips value="tenant" onChange={() => {}} />, { locale: 'en' });
    expect(screen.getByRole('group', { name: 'Scope' })).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Tenant' })).toHaveAttribute('aria-pressed', 'true');
    });
    enView.unmount();

    const arView = renderWithProviders(<ScopeChips value="tenant" onChange={() => {}} />, { locale: 'ar' });
    expect(screen.getByRole('group', { name: 'النطاق' })).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'مؤسسة' })).toHaveAttribute('aria-pressed', 'true');
    });
    expect(screen.getByRole('button', { name: 'الكل' })).toBeInTheDocument();
    expect(findUntranslated(arView.container)).toEqual([]);
  });

  it('renders CurlBlock in English and Arabic with LTR command isolation', () => {
    const enView = renderWithProviders(<CurlBlock value="curl https://example.test" />, { locale: 'en' });
    expect(screen.getByLabelText('curl command')).toHaveAttribute('dir', 'ltr');
    expect(screen.getByRole('button', { name: 'Copy curl' })).toHaveTextContent('Copy');
    enView.unmount();

    const arView = renderWithProviders(<CurlBlock value="curl https://example.test" />, { locale: 'ar' });
    const pre = screen.getByLabelText('أمر الطلب');
    expect(pre).toHaveAttribute('dir', 'ltr');
    expect(screen.getByRole('button', { name: 'نسخ أمر الطلب' })).toHaveTextContent('نسخ');
    expect(findUntranslated(arView.container)).toEqual([]);
  });
});

describe('AuditModule EN/AR rendering (#302)', () => {
  it('renders capability-denied state in English and Arabic', async () => {
    const denied = ['shipments.read'];
    const enView = renderWithProviders(<AuditModule />, { locale: 'en', capabilities: denied });
    const enHint = 'You do not have permission to view the audit log.';
    expect(await screen.findByText(enHint)).toBeInTheDocument();
    enView.unmount();

    const arView = renderWithProviders(<AuditModule />, { locale: 'ar', capabilities: denied });
    expect(await screen.findByText('ليست لديك صلاحية لعرض سجل التدقيق.')).toBeInTheDocument();
    expect(screen.getByText('سجل')).toBeInTheDocument();
    expect(screen.getByText('التدقيق')).toBeInTheDocument();
    expect(findUntranslated(arView.container)).toEqual([]);
  });

  it('renders audit table headers, pills, and detail drawer in English and Arabic', async () => {
    const recentIso = new Date().toISOString();
    const origList = api.ui_list_resource_v1;
    vi.spyOn(api, 'ui_list_resource_v1').mockImplementation((resource, opts) => {
      if (resource === 'audit_table_changes') {
        return Promise.resolve({
          rows: [
            {
              id: 'aud_i18n_1',
              schema_name: 'public',
              table_name: 'route_runs',
              op: 'INSERT',
              pk: { id: 'run_42' },
              changed_by: 'usr_ops_1',
              correlation_id: 'cor_123',
              created_at: recentIso,
            },
          ],
          total: 1,
          page: 0,
          page_size: 100,
        }) as never;
      }
      return origList(resource, opts);
    });

    const enView = renderWithProviders(<AuditModule />, { locale: 'en', capabilities: ['all'] });
    expect(await screen.findByText('Audit activity · governed access')).toBeInTheDocument();
    expect(screen.getByText('window · 24h')).toBeInTheDocument();
    expect(await screen.findByText('When')).toBeInTheDocument();
    const enHeaders = ['Who', 'What changed', 'Item', 'Action', 'Table', 'Activity reference'];
    for (const header of enHeaders) {
      expect(screen.getByText(header)).toBeInTheDocument();
    }
    enView.unmount();

    renderWithProviders(<AuditModule />, { locale: 'ar', capabilities: ['all'] });

    expect(await screen.findByText('نشاط التدقيق · وصول خاضع للحوكمة')).toBeInTheDocument();
    expect(screen.getByText('النافذة · 24 س')).toBeInTheDocument();
    expect(await screen.findByText('الوقت')).toBeInTheDocument();
    const arHeaders = ['المنفّذ', 'ما الذي تغيّر', 'العنصر', 'العملية', 'الجدول', 'مرجع النشاط'];
    for (const header of arHeaders) {
      expect(screen.getByText(header)).toBeInTheDocument();
    }

    fireEvent.click(await screen.findByText('route_runs'));

    expect(await screen.findByRole('heading', { name: 'نشاط التدقيق' })).toBeInTheDocument();
    expect(screen.getByText('ملخص التغيير')).toBeInTheDocument();
    const details = screen.getByTestId('audit-drawer-body');
    expect(details).toHaveTextContent(/التغيير: إدراج/);
    expect(details).toHaveTextContent('عُدِّل بواسطة: usr_ops_1');
    expect(details).toHaveTextContent('مرجع النشاط: cor_123');
    expect(findUntranslated(details)).toEqual([]);
    const bdiNodes = [...document.querySelectorAll('bdi')].map((el) => el.textContent);
    expect(bdiNodes).toContain('route_runs');
  });
});

describe('ReportingModule EN/AR rendering (#302)', () => {
  it('renders capability-denied state in English and Arabic', async () => {
    const denied = ['shipments.read'];
    const enView = renderWithProviders(<ReportingModule />, { locale: 'en', capabilities: denied });
    const enHint = 'You do not have permission to view reporting projections.';
    expect(await screen.findByText(enHint)).toBeInTheDocument();
    enView.unmount();

    const arView = renderWithProviders(<ReportingModule />, { locale: 'ar', capabilities: denied });
    expect(await screen.findByText('ليست لديك صلاحية لعرض إسقاطات التقارير.')).toBeInTheDocument();
    expect(screen.getByText('التقارير')).toBeInTheDocument();
    expect(findUntranslated(arView.container)).toEqual([]);
  });

  it('renders English and Arabic headers, source chips, groups, freshness pill, and units', async () => {
    const origList = api.ui_list_resource_v1;
    vi.spyOn(api, 'ui_list_resource_v1').mockImplementation((resource, opts) => {
      if (resource === 'kpi_rollup_directory') {
        return Promise.resolve({
          rows: [
            {
              id: 'k1',
              kpi_key: 'on_time_delivery_rate',
              kpi_label: 'On-time',
              group_label: 'Operations',
              format: 'percent',
              value_num: 94,
              scope_label: 'Tenant',
              is_active: true,
              is_fresh: true,
              is_stale: false,
              has_rollup: true,
            },
            {
              id: 'k2',
              kpi_key: 'exception_rate',
              kpi_label: 'Exceptions',
              group_label: 'Operations',
              format: 'percent',
              value_num: 2.1,
              scope_label: 'Tenant',
              is_active: true,
              is_fresh: false,
              is_stale: true,
              has_rollup: true,
            },
          ],
          total: 2,
          page: 0,
          page_size: 100,
        }) as never;
      }
      return origList(resource, opts);
    });

    const enView = renderWithProviders(<ReportingModule />, { locale: 'en', capabilities: ['all'] });
    const enFreshness = await screen.findByTestId('kpi-freshness-pill');
    expect(enFreshness).toHaveTextContent('fresh 1/2 · 1 stale');
    enView.unmount();

    renderWithProviders(<ReportingModule />, { locale: 'ar', capabilities: ['all'] });

    await waitFor(() => {
      expect(screen.getByTestId('kpi-strip-canonical')).toBeInTheDocument();
    });

    expect(screen.getByText('التقارير')).toBeInTheDocument();
    expect(screen.getByText('— ملخّص تشغيلي')).toBeInTheDocument();
    expect(screen.getAllByText('ملخصات المؤشرات اليومية').length).toBeGreaterThanOrEqual(5);

    const freshnessPill = await screen.findByTestId('kpi-freshness-pill');
    expect(freshnessPill).toHaveTextContent('محدّث 1/2 · مؤشر قديم واحد');
    expect(freshnessPill).toHaveAttribute(
      'title',
      'دليل ملخصات المؤشرات: 1 محدّثة (أقل من 24 ساعة)، 2 بملخصات، تعريفان نشطان',
    );

    for (const group of ['العمليات', 'السوق', 'التكاملات', 'سير العمل']) {
      expect(screen.getByText(group)).toBeInTheDocument();
    }

    const cod = await screen.findByTestId('kpi-card-cod_collection_rate');
    await waitFor(() => expect(cod.textContent).toMatch(/97\.6٪/));
    const dispatch = await screen.findByTestId('kpi-card-avg_dispatch_time_minutes');
    await waitFor(() => expect(dispatch.textContent).toMatch(/12 د/));
    const avgRun = await screen.findByTestId('kpi-card-workflow_avg_run_seconds');
    await waitFor(() => expect(avgRun.textContent).toMatch(/1\.4 ث/));
  });
});
