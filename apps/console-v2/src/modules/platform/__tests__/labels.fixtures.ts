import { afterEach, beforeEach, expect, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import type userEvent from '@testing-library/user-event';
import * as api from '@/lib/api';
import type { IdentityProviderMockValue } from '@/lib/identity';

export const REAL_GET_LOOKUPS = api.getLookups;

export const REAL_UI_LIST_RESOURCE = api.ui_list_resource_v1;

export function mockLabelRenderStatusLookups() {
  vi.spyOn(api, 'getLookups').mockImplementation((category) =>
    category === 'label_render_job_status'
      ? [
          {
            value: 'queued',
            label: 'Queued',
            is_default: true,
            rank: 10,
            metadata: { backend_values: ['pending'] },
          },
          {
            value: 'completed',
            label: 'Completed',
            is_default: false,
            rank: 20,
            metadata: { backend_values: ['succeeded'] },
          },
          {
            value: 'failed',
            label: 'Failed',
            is_default: false,
            rank: 30,
            metadata: { backend_values: ['failed'] },
          },
        ]
      : REAL_GET_LOOKUPS(category),
  );
}

export function labelTypeRows() {
  return [
    {
      value: 'shipping',
      label: 'Shipping',
      is_default: true,
      rank: 10,
      metadata: { compatible_target_types: ['shipment'] },
    },
    {
      value: 'route',
      label: 'Route',
      is_default: false,
      rank: 40,
      metadata: { compatible_target_types: ['route_run'] },
    },
    {
      value: 'container',
      label: 'Container',
      is_default: false,
      rank: 50,
      metadata: { compatible_target_types: ['handling_unit'] },
    },
    {
      value: 'transfer',
      label: 'Transfer',
      is_default: false,
      rank: 60,
      metadata: { compatible_target_types: ['warehouse_transfer'] },
    },
  ];
}

export function mockLabelDesignerFieldCatalog() {
  vi.spyOn(api, 'label_designer_get_field_catalog').mockResolvedValue({
    ok: true,
    value: {
      version: 1,
      fields: [
        {
          key: 'recipient_name',
          value_path: 'recipient_name',
          label_en: 'Recipient Name',
          label_ar: 'Recipient Name',
          group: 'Recipient',
          data_type: 'string',
          example: 'Ahmed',
        },
        {
          key: 'tracking_number',
          value_path: 'tracking_number',
          label_en: 'Tracking Number',
          label_ar: 'Tracking Number',
          group: 'Shipment',
          data_type: 'string',
          example: 'DXX123456789',
        },
      ],
    },
  });
}

export async function openLabelDesignComposer(user: ReturnType<typeof userEvent.setup>) {
  if (screen.queryByTestId('label-designer-inline-studio')) return;
  const button = await screen.findByRole('button', { name: /Open Label Designer/i });
  await waitFor(() => expect(button).not.toBeDisabled());
  await user.click(button);
}

export async function openSharedDesignerCodeTab(user: ReturnType<typeof userEvent.setup>) {
  await screen.findByTestId('label-design-composer');
  const codeTab = screen.queryByTestId('label-design-shared-tab-code');
  if (codeTab) await user.click(codeTab);
  return screen.getByLabelText('Draft JSON') as HTMLTextAreaElement;
}

export async function createAndPublishSharedDesignerDraft(user: ReturnType<typeof userEvent.setup>) {
  const composer = within(await screen.findByTestId('label-design-composer'));
  await user.click(composer.getByRole('button', { name: 'Create draft' }));
  const publish = composer.getByRole('button', { name: 'Publish' });
  await waitFor(() => expect(publish).toBeEnabled());
  await user.click(publish);
}

export function mockExistingLabelDraftUpdates(drafts: api.LabelDesignDraft[]) {
  return vi.spyOn(api, 'label_designer_update_draft').mockImplementation(async (args) => {
    const draft = drafts.find((row) => row.id === args.draft_id);
    if (!draft) return { ok: false, error: { code: 'draft_not_found', message: 'Draft not found' } };
    draft.draft_value = args.draft_value ?? draft.draft_value;
    draft.draft_name = args.draft_name ?? draft.draft_name;
    draft.label_type = args.label_type ?? draft.label_type;
    return { ok: true, draft };
  });
}

export async function readSharedDesignerJson(user: ReturnType<typeof userEvent.setup>) {
  return JSON.parse((await openSharedDesignerCodeTab(user)).value);
}

export async function returnToSharedDesignerVisualTab(user: ReturnType<typeof userEvent.setup>) {
  const visualTab = screen.queryByTestId('label-design-shared-tab-visual');
  if (visualTab) await user.click(visualTab);
}

export const labelDesignIdentity: IdentityProviderMockValue = {
  user: {
    id: 'usr_label_designer',
    organization_id: 'org_label_designer',
    access_scope_type: 'tenant' as const,
    access_scope_id: null,
  },
  scope: { tenant: { id: 'org_label_designer', label: 'Label Designer Tenant', rank: 2 as const } },
  capabilities: ['labels.read', 'label_design.read', 'label_design.write'],
};

export function installLabelsMocks() {
  beforeEach(() => {
    mockLabelDesignerFieldCatalog();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined });
    document.body.style.pointerEvents = '';
    document.body.removeAttribute('data-scroll-locked');
  });
}
