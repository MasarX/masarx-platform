// labels-drafts-catalog.test.tsx: Labels draft defaults, summaries, scopes and statuses come from the catalog in Arabic (issue #1613).
import { afterEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '@/test/render';
import { LabelsModule } from '@/modules/platform/labels';
import * as api from '@/lib/api';
import type { IdentityProviderMockValue } from '@/lib/identity';
import { englishT, fill } from '@/lib/i18n';
import ar from '@/lib/seed-raw/i18n/areas/ar/platform-labels';
import { draftStatusName } from '@masarx/ui/label-designer/utils';

const AR = ar.platformLabels;
// Draft status names live in the shared ui.labelDesigner catalog; written out here.
const AR_DRAFT_STATUS = { draft: 'مسودة', published: 'منشور', archived: 'مؤرشف' } as const;
const REAL_GET_LOOKUPS = api.getLookups;
const REAL_UI_LIST_RESOURCE = api.ui_list_resource_v1;
const SCOPES = ['tenant', 'client', 'sender'] as const;
const SCOPE_IDS = { tenant: 'org_drafts_catalog', client: 'client_drafts_catalog', sender: 'sender_drafts_catalog' };
const SCOPE_LABELS = { tenant: 'Drafts Catalog Tenant', client: 'Drafts Catalog Client', sender: 'Drafts Catalog Sender' };

const identity: IdentityProviderMockValue = {
  user: { id: 'usr_drafts_catalog', organization_id: SCOPE_IDS.tenant, access_scope_type: 'tenant' as const, access_scope_id: null },
  scope: { tenant: { id: SCOPE_IDS.tenant, label: SCOPE_LABELS.tenant, rank: 2 as const } },
  capabilities: ['labels.read', 'label_design.read', 'label_design.write'],
};

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function draftRow(status: api.LabelDesignDraft['status']): api.LabelDesignDraft {
  return {
    id: `draft_catalog_${status}`,
    organization_id: SCOPE_IDS.tenant,
    scope_type: 'tenant',
    scope_id: SCOPE_IDS.tenant,
    label_type: 'shipping',
    draft_name: `Synthetic ${status} design`,
    draft_value: { templates: { shipping: { page: {}, blocks: [{ section_key: 'block_1', value_path: 'tracking_number' }] } } },
    status,
    created_at: '2026-05-06T00:00:00Z',
    updated_at: '2026-05-06T00:01:00Z',
  };
}

function mockLabelDesignBackend(drafts: api.LabelDesignDraft[] = []) {
  vi.spyOn(api, 'label_designer_get_field_catalog').mockResolvedValue({
    ok: true,
    value: { version: 1, fields: [{ key: 'tracking_number', value_path: 'tracking_number', label_en: 'Tracking number', group: 'Shipment', data_type: 'string', example: 'TRK-0001' }] },
  });
  vi.spyOn(api, 'label_designer_list_drafts').mockResolvedValue({ ok: true, drafts });
  vi.spyOn(api, 'getLookups').mockImplementation((category) => (category === 'label_type' ? [] : REAL_GET_LOOKUPS(category)));
  vi.spyOn(api, 'ui_list_resource_v1').mockImplementation((resource, opts) => {
    if (resource === 'lookup_values') {
      return Promise.resolve({ rows: [{ value: 'shipping', label: 'Shipping', is_default: true, rank: 10, sort_order: 10, category: 'label_type', status: 'active' }], total: 1 });
    }
    if (resource === 'clients') {
      return Promise.resolve({ rows: [{ id: SCOPE_IDS.client, organization_id: SCOPE_IDS.tenant, name: SCOPE_LABELS.client, status: 'active' }], total: 1 });
    }
    if (resource === 'sender_summary') {
      return Promise.resolve({
        rows: [{ sender_id: SCOPE_IDS.sender, sender_name: SCOPE_LABELS.sender, client_id: SCOPE_IDS.client, client_label: SCOPE_LABELS.client, organization_id_resolved: SCOPE_IDS.tenant, sender_status: 'active' }],
        total: 1,
      });
    }
    return REAL_UI_LIST_RESOURCE(resource, opts);
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Labels drafts, scopes and statuses in Arabic', () => {
  it('shows each draft status and the draft summary from the catalog', async () => {
    mockLabelDesignBackend([draftRow('draft'), draftRow('published'), draftRow('archived')]);
    renderWithProviders(<LabelsModule />, { locale: 'ar', identity });

    // Counts match any digits, so the test holds whichever number formatter the counts use.
    const count = (template: string, name: string) => escapeRegExp(template).replace(escapeRegExp(`{${name}}`), '\\S+');
    const summary = new RegExp(`^${[
      count(AR.labelTemplateSpecDesignerPreview.blocks, 'length'),
      count(AR.labelTemplateSpecDesignerPreview.assets, 'assetsCount'),
      escapeRegExp(fill(AR.labelDesign.sampleField, { value: 'tracking_number' })),
    ].join(' - ')}$`);
    for (const status of ['draft', 'published', 'archived'] as const) {
      const card = await screen.findByTestId(`label-design-draft-draft_catalog_${status}`);
      expect(within(card).getByText(AR_DRAFT_STATUS[status])).toBeInTheDocument();
      expect(within(card).queryByText(status)).toBeNull();
      expect(within(card).getByText(summary)).toBeInTheDocument();
    }
    // English keeps today's wording, so the existing English assertions in labels.test.tsx still hold.
    expect(draftStatusName('published', 'en')).toBe('published');
    expect(englishT('platformLabels.labelDesign.sampleField')).toBe('Sample field {value}');
  });

  it.each(SCOPES)('names the %s scope, draft defaults and publish confirmation from the catalog', async (scope) => {
    mockLabelDesignBackend();
    const created: api.LabelDesignDraft = { ...draftRow('draft'), id: `draft_catalog_${scope}`, scope_type: scope, scope_id: SCOPE_IDS[scope] };
    vi.spyOn(api, 'label_designer_create_draft').mockResolvedValue({ ok: true, draft: created });
    vi.spyOn(api, 'label_designer_update_draft').mockImplementation(async () => ({ ok: true, draft: created }));
    vi.spyOn(api, 'label_designer_validate_label_design_draft').mockResolvedValue({ ok: true, errors: [] });
    const publishSpy = vi.spyOn(api, 'label_designer_publish_label_design_draft').mockResolvedValue({
      ok: true,
      settings_version_id: `sv_catalog_${scope}`,
      scope_type: scope,
      scope_id: SCOPE_IDS[scope],
      schema_version: 1,
      version: 1,
    });
    const user = userEvent.setup();
    renderWithProviders(<LabelsModule />, { locale: 'ar', identity });

    const workbench = await screen.findByTestId('label-designer-workbench');
    const scopeSelect = within(workbench).getByLabelText(AR.labelsModule.designPublishScope);
    expect(within(scopeSelect).getByRole('option', { name: AR.labelDesign.scopes[scope] })).toBeInTheDocument();
    await waitFor(() => expect(scopeSelect).not.toBeDisabled());
    if (scope !== 'tenant') await user.selectOptions(scopeSelect, scope);
    const scopeName = fill(AR.labelDesign.scopeDisplay[scope], { value: SCOPE_LABELS[scope] });
    await waitFor(() => expect(within(workbench).getAllByText(scopeName).length).toBeGreaterThanOrEqual(1));
    if (scope === 'sender') {
      const senderSelect = within(workbench).getByLabelText(AR.labelsModule.senderLabelDesignScope);
      expect(senderSelect).toHaveTextContent(fill(AR.labelDesign.senderOptionClient, { value: SCOPE_LABELS.client }));
    }

    const composerNode = await screen.findByTestId('label-design-composer');
    const composer = within(composerNode);
    expect(composerNode).toHaveTextContent(scopeName);
    await waitFor(() => {
      expect(composer.getByTestId('label-design-shared-draft-name')).toHaveValue(fill(AR.labelDesign.draftName, { value: 'shipping' }));
    });
    expect(composer.getByDisplayValue(AR.labelDesign.changeReason[scope])).toBeInTheDocument();

    await user.click(composer.getByTestId('label-design-shared-create-draft'));
    await waitFor(() => expect(screen.getByTestId('label-design-save-readback')).toHaveTextContent(AR_DRAFT_STATUS.draft));
    const publish = composer.getByTestId('label-design-shared-publish-draft');
    await waitFor(() => expect(publish).toBeEnabled());
    await user.click(publish);

    await waitFor(() => {
      expect(publishSpy).toHaveBeenCalledWith(created.id, AR.labelDesign.changeReason[scope], { scopeType: scope, scopeId: SCOPE_IDS[scope] });
    });
    await waitFor(() => {
      const readback = screen.getByTestId('label-design-save-readback');
      expect(readback).toHaveTextContent(AR_DRAFT_STATUS.published);
      expect(readback).toHaveTextContent(AR.labelDesign.scopes[scope]);
      expect(readback).not.toHaveTextContent(/published|Tenant|Client|Sender/);
    });
    expect(composer.getByTestId('label-design-shared-draft-select')).toHaveTextContent(`• ${AR_DRAFT_STATUS.published}`);
    expect(englishT(`platformLabels.labelDesign.changeReason.${scope}`)).toBe(`Activate ${scope} label design from Console V2`);
  });

  it('names renderer readiness statuses from the catalog', async () => {
    mockLabelDesignBackend();
    vi.spyOn(api, 'ui_label_renderer_readiness_v1').mockResolvedValue({
      ok: true,
      scope: { scope_type: 'tenant', scope_id: SCOPE_IDS.tenant },
      renderer_provider: { status: 'ready', provider_name: 'local_label_renderer', invoke_secret: 'redacted' },
      render_policy: { status: 'ready', missing: [], value: {} },
      print_profile: { status: 'ready', missing: [], value: {} },
      printer_certification: { status: 'missing', missing: ['printer_certification'], evidence: {} },
    });
    renderWithProviders(<LabelsModule />, { locale: 'ar', identity });

    const card = await screen.findByTestId('label-renderer-readiness-card');
    await waitFor(() => expect(card).toHaveAttribute('data-printer-certification-status', 'missing'));
    expect(card).toHaveTextContent(fill(AR.labelRendererReadinessCard.provider, { value: AR.labelRendererReadinessCard.statuses.ready }));
    expect(card).toHaveTextContent(fill(AR.labelRendererReadinessCard.printerCertification, { value: AR.labelRendererReadinessCard.statuses.missing }));
    expect(englishT('platformLabels.labelRendererReadinessCard.statuses.ready')).toBe('Ready');
  });

  it.each([
    ['en', 'shipping'],
    ['ar', 'شحن'],
  ] as const)('names the draft card label type in %s', async (locale, typeName) => {
    mockLabelDesignBackend([draftRow('draft')]);
    renderWithProviders(<LabelsModule />, { locale, identity });

    const card = await screen.findByTestId('label-design-draft-draft_catalog_draft');
    expect(within(card).getByText(typeName)).toBeInTheDocument();
    if (locale === 'ar') expect(within(card).queryByText('shipping')).toBeNull();
  });
});
