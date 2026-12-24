import { afterEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import * as api from '@/lib/api';
import { DISPLAY_TIME_ZONE, TenantTimeZoneSync, fill } from '@/lib/i18n';
import { getConsoleCatalog, translateCatalog } from '@/lib/i18n-catalog';
import { LabelDesignComposer } from '@/modules/platform/label-design-composer';
import { LabelsModule } from '@/modules/platform/labels';
import { renderWithProviders } from '@/test/render';

const TENANT_ID = 'org_label_formats';
const PUBLISHED_AT = '2026-01-15T12:30:45Z';
const ARCHIVED_AT = '2026-01-15T12:31:45Z';
const RETRY_AT = '2026-01-15T12:32:45Z';
const EXPIRES_AT = '2026-01-15T12:33:45Z';
const REAL_LIST_RESOURCE = api.ui_list_resource_v1;
const REAL_RESOLVE_SETTINGS = api.resolveSettings;
const LOCALES = [
  { locale: 'en', intlLocale: 'en-GB' },
  { locale: 'ar', intlLocale: 'ar-SA' },
] as const;

const draft: api.LabelDesignDraft = {
  id: 'draft_label_formats',
  organization_id: TENANT_ID,
  scope_type: 'tenant',
  scope_id: TENANT_ID,
  label_type: 'shipping',
  draft_name: 'Sample design',
  draft_value: { templates: { shipping: { blocks: [] } } },
  status: 'draft',
  created_at: PUBLISHED_AT,
  updated_at: PUBLISHED_AT,
};

afterEach(() => vi.restoreAllMocks());

describe.each(LOCALES)('label formatters in $intlLocale', ({ locale, intlLocale }) => {
  it('shows the tenant day and time and grouped render and retry counts', async () => {
    vi.spyOn(navigator, 'languages', 'get').mockReturnValue([intlLocale]);
    // At this instant Kiritimati and the browser can both be on the 16th.
    const day = (timeZone: string) => new Intl.DateTimeFormat('en', { day: 'numeric', timeZone })
      .format(new Date(PUBLISHED_AT));
    const tenantZone = day(DISPLAY_TIME_ZONE) === '16' ? 'Pacific/Honolulu' : 'Pacific/Kiritimati';
    const localeDate = new Intl.DateTimeFormat(intlLocale, {
      calendar: 'gregory', year: 'numeric', month: 'numeric', day: 'numeric', timeZone: tenantZone,
    });
    const localeDateTime = new Intl.DateTimeFormat(intlLocale, {
      calendar: 'gregory', hour12: true,
      year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit',
      timeZone: tenantZone,
    });
    const localeNumber = new Intl.NumberFormat(intlLocale);
    const t = (key: string) => translateCatalog(getConsoleCatalog(locale), `platformLabels.${key}`);

    vi.spyOn(api, 'resolveSettings').mockImplementation((category, scope) =>
      category === 'tenant_default_timezone'
        ? Promise.resolve({
          category, value: { iana: tenantZone }, resolved_from: 'tenant', ladder_path: [],
          settings_resolution_id: 'settings_label_zone', override_of: null,
        })
        : REAL_RESOLVE_SETTINGS(category, scope));
    vi.spyOn(api, 'ui_list_resource_v1').mockImplementation((resource, opts) => {
      if (resource === 'label_template_directory') {
        return Promise.resolve({
          rows: [{
            id: 'template_label_formats', template_key: 'Sample template', last_used_at: PUBLISHED_AT,
            render_count: 3045, completed_count: 2044, failed_count: 1001,
          }],
          total: 1,
        });
      }
      if (resource === 'label_jobs') {
        return Promise.resolve({
          rows: [
            { id: 'job_open', status: 'succeeded', completed_at: PUBLISHED_AT, output_file_url: 'labels/sample.pdf' },
            { id: 'job_retry', status: 'failed', scheduled_at: RETRY_AT, attempts: 1003, max_attempts: 2004 },
          ],
          total: 2,
        });
      }
      return REAL_LIST_RESOURCE(resource, opts);
    });
    vi.spyOn(api, 'label_designer_list_drafts').mockResolvedValue({
      ok: true, drafts: [{ ...draft, status: 'archived', published_at: PUBLISHED_AT, archived_at: ARCHIVED_AT }],
    });
    vi.spyOn(api, 'resolve_resource_download_url_v1').mockResolvedValue({
      ok: true, url: '/signed/labels/sample.pdf', expires_at: EXPIRES_AT,
    });
    vi.spyOn(window, 'open').mockReturnValue(null);

    renderWithProviders(<><TenantTimeZoneSync /><LabelsModule /></>, {
      locale,
      identity: {
        authStatus: 'authenticated',
        scope: { tenant: { id: TENANT_ID, rank: 2 } },
        capabilities: ['labels.read', 'labels.download', 'label_design.read'],
      },
    });

    const user = userEvent.setup();
    const draftCard = await screen.findByTestId(`label-design-draft-${draft.id}`);
    await user.click(screen.getByTestId('labels-tab-templates'));
    const templateCell = await screen.findByRole('cell', { name: 'Sample template' });
    const templateRow = templateCell.closest('tr');
    await waitFor(() => {
      expect(templateRow?.textContent).toContain(localeDate.format(new Date(PUBLISHED_AT)));
      expect(templateRow?.textContent).toContain(
        `${localeNumber.format(3045)} (${localeNumber.format(2044)}/${localeNumber.format(1001)})`,
      );
    });
    await user.click(screen.getByTestId('labels-tab-queue'));
    const failureCard = await screen.findByTestId('label-print-failure-readback');
    const openCard = await screen.findByTestId('label-print-handoff-latest-job');
    await userEvent.setup().click(within(openCard).getByRole('button', { name: t('labelsModule.openLabel') }));
    const expiryCard = await screen.findByTestId('label-download-handoff-readback');

    await waitFor(() => {
      expect(draftCard.textContent).toContain(fill(t('labelDesignDraftsPanel.published'), {
        value: localeDateTime.format(new Date(PUBLISHED_AT)),
      }));
      expect(draftCard.textContent).toContain(fill(t('labelDesignDraftsPanel.archived'), {
        value: localeDateTime.format(new Date(ARCHIVED_AT)), value2: '',
      }));
      expect(failureCard.textContent).toContain(localeDateTime.format(new Date(RETRY_AT)));
      expect(failureCard.textContent).toContain(`${localeNumber.format(1003)}/${localeNumber.format(2004)}`);
      expect(expiryCard.textContent).toContain(localeDateTime.format(new Date(EXPIRES_AT)));
    });
  });

  it('groups the published numeric version in the designer', async () => {
    vi.spyOn(navigator, 'languages', 'get').mockReturnValue([intlLocale]);
    vi.spyOn(api, 'label_designer_list_assets').mockResolvedValue({
      ok: true, assets: [{ name: 'Sample asset', path: 'assets/sample.png' }],
    });
    vi.spyOn(api, 'label_designer_update_draft').mockResolvedValue({ ok: true, draft });
    vi.spyOn(api, 'label_designer_validate_label_design_draft').mockResolvedValue({ ok: true, errors: [] });
    vi.spyOn(api, 'label_designer_publish_label_design_draft').mockResolvedValue({
      ok: true, version: 1234, settings_version_id: 'settings_label_formats',
    });

    renderWithProviders(
      <LabelDesignComposer
        scopeType="tenant"
        scopeId={TENANT_ID}
        scopeLabel="Sample tenant"
        initialDraft={draft}
        labelTypes={[{ value: 'shipping', label: 'Shipping' }]}
        canWrite
        onClose={() => {}}
      />,
      { locale },
    );

    if (locale === 'ar') {
      const assets = within(screen.getByTestId('label-designer-asset-workbench'));
      const count = new Intl.NumberFormat(intlLocale).format(1);
      expect(await assets.findByText(`عدد الأصول المتاحة في المصمم: ${count}`)).toBeInTheDocument();
    }

    await userEvent.setup().click(screen.getByTestId('label-design-shared-publish-draft'));
    const readback = screen.getByTestId('label-design-save-readback');
    await waitFor(() => {
      expect(readback.textContent).toContain(new Intl.NumberFormat(intlLocale).format(1234));
    });
  });
});
