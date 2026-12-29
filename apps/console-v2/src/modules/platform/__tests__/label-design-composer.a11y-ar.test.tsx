import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import * as api from '@/lib/api';
import { LabelDesignComposer } from '@/modules/platform/label-design-composer';
import { renderWithProviders } from '@/test/render';

const TENANT_ID = 'org_label_ar_wcag';

const SAMPLE_DRAFT: api.LabelDesignDraft = {
  id: 'draft_ar_wcag_1',
  organization_id: TENANT_ID,
  scope_type: 'tenant',
  scope_id: TENANT_ID,
  label_type: 'shipping',
  draft_name: 'مسودة ملصق الشحن',
  draft_value: {
    templates: {
      shipping: {
        template_key: 'shipping',
        label_type: 'shipping',
        page: { width_inch: 4, height_inch: 6, dpi: 203, margin_inch: 0.12 },
        blocks: [{ type: 'text', x: 12, y: 12, width: 140, height: 22, value_path: 'tracking_number' }],
        assets: [],
      },
    },
  },
  status: 'draft',
  created_at: '2026-01-15T12:00:00Z',
  updated_at: '2026-01-15T12:00:00Z',
};

const SAMPLE_FIELDS = [
  {
    key: 'tracking_number',
    value_path: 'tracking_number',
    label_en: 'Tracking Number',
    label_ar: 'رقم التتبع',
  },
  { key: 'service_type', value_path: 'service_type', label_en: 'Service Type', label_ar: 'نوع الخدمة' },
  {
    key: 'service_level_label',
    value_path: 'service_level_label',
    label_en: 'Service Level',
    label_ar: 'مستوى الخدمة',
  },
  {
    key: 'payment_term_label',
    value_path: 'payment_term_label',
    label_en: 'Payment Term',
    label_ar: 'طريقة الدفع',
  },
];

function stubComposerApis() {
  vi.spyOn(api, 'label_designer_get_field_catalog').mockResolvedValue({
    ok: true,
    value: { fields: SAMPLE_FIELDS },
  });
  vi.spyOn(api, 'label_designer_list_assets').mockResolvedValue({
    ok: true,
    assets: [{ name: 'logo.png', path: `${TENANT_ID}/designer/logo.png`, content_type: 'image/png' }],
  });
  vi.spyOn(api, 'label_designer_list_drafts').mockResolvedValue({
    ok: true,
    drafts: [SAMPLE_DRAFT],
  });
}

afterEach(() => vi.restoreAllMocks());

describe('LabelDesignComposer Arabic RTL & WCAG 2.2 AA regressions', () => {
  it('renders embedded DraftWorkflow in Arabic with zero English UI labels, >=24px field buttons, and wrapping toolbar', async () => {
    stubComposerApis();

    renderWithProviders(
      <LabelDesignComposer
        scopeType="tenant"
        scopeId={TENANT_ID}
        scopeLabel="المؤسسة التجريبية"
        initialDraft={SAMPLE_DRAFT}
        labelTypes={[{ value: 'shipping', label: 'ملصق شحن' }]}
        canWrite
        onClose={() => {}}
      />,
      { locale: 'ar' },
    );

    const visualEditor = screen.getByTestId('label-design-visual-editor');
    await waitFor(() => {
      expect(within(visualEditor).getByTestId('label-design-shared-canvas-undo')).toHaveTextContent('تراجع');
      expect(within(visualEditor).getByTestId('label-design-shared-canvas-redo')).toHaveTextContent('إعادة');
      expect(within(visualEditor).getByTestId('label-design-shared-catalog-sidebar')).toBeInTheDocument();
    });

    expect(within(visualEditor).getByText('سير عمل المسودات')).toBeInTheDocument();
    expect(within(visualEditor).getByTestId('label-design-shared-create-draft')).toHaveTextContent(
      'إنشاء مسودة',
    );
    expect(within(visualEditor).getByTestId('label-design-shared-save-draft')).toHaveTextContent(
      'حفظ المسودة',
    );
    expect(within(visualEditor).getByTestId('label-design-shared-validate-draft')).toHaveTextContent(
      'التحقق',
    );
    expect(within(visualEditor).getByTestId('label-design-shared-publish-draft')).toHaveTextContent('نشر');

    const text = visualEditor.textContent ?? '';
    for (const forbidden of [
      'Draft Workflow',
      'Create draft',
      'Save draft',
      'Validate',
      'Publish',
      'Undo',
      'Redo',
      'Hide grid',
      'Snap',
      'Fields (',
    ]) {
      expect(text).not.toContain(forbidden);
    }

    const sidebar = within(visualEditor).getByTestId('label-design-shared-catalog-sidebar');
    for (const field of SAMPLE_FIELDS) {
      const btn = within(sidebar).getByText(field.value_path).closest('button');
      expect(btn).not.toBeNull();
      expect(btn!.className).toContain('min-h-[28px]');
    }

    const toolbarControls = within(visualEditor).getByTestId('label-design-shared-canvas-toolbar-controls');
    expect(toolbarControls.className).toContain('flex-wrap');
  });

  it.each([
    { locale: 'en' as const, visibleLabel: 'Drop image asset' },
    { locale: 'ar' as const, visibleLabel: 'أسقط ملف الصورة' },
  ])(
    'matches WCAG 2.5.3 Label in Name on the asset dropzone in $locale',
    async ({ locale, visibleLabel }) => {
      stubComposerApis();

      renderWithProviders(
        <LabelDesignComposer
          scopeType="tenant"
          scopeId={TENANT_ID}
          scopeLabel="Sample tenant"
          initialDraft={SAMPLE_DRAFT}
          labelTypes={[{ value: 'shipping', label: 'Shipping' }]}
          canWrite
          onClose={() => {}}
        />,
        { locale },
      );

      const dropzone = screen.getByTestId('label-designer-asset-dropzone');
      expect(dropzone).toHaveAttribute('role', 'button');
      // Must not override accessible name with mismatched text that omits the visible label.
      expect(dropzone).not.toHaveAttribute('aria-label');
      expect(dropzone).toHaveTextContent(visibleLabel);
      expect(dropzone).toHaveTextContent('PNG / JPEG / WebP');
      expect(screen.getByRole('button', { name: new RegExp(visibleLabel) })).toBe(dropzone);
    },
  );

  it('keeps RTL-safe select chevron clearance and >=24px target height rules in label-designer-shared.css', () => {
    const cssPath = path.resolve(__dirname, '../../../styles/label-designer-shared.css');
    const css = readFileSync(cssPath, 'utf8');
    expect(css).toContain('.min-h-\\[28px\\] { min-height: 28px; }');
    expect(css).toContain('[data-testid="label-designer-workbench"] select');
    expect(css).toMatch(/padding-inline-end:\s*2rem/);
  });
});
