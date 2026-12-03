// labels-read-errors.test.tsx: every Labels read that fails shows the shared
// error state with a Retry action, and a retry that succeeds recovers (issue #1617).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '@/test/render';
import { LabelsModule } from '@/modules/platform/labels';
import * as api from '@/lib/api';
import { englishT } from '@/lib/i18n';
import type { IdentityProviderMockValue } from '@/lib/identity';
import { en } from '@/lib/seed-raw/i18n/en.js';
import { ar } from '@/lib/seed-raw/i18n/ar.js';

const REAL_UI_LIST_RESOURCE = api.ui_list_resource_v1;
const READ_FAILURE = () => new Error('synthetic read failure');

const identity: IdentityProviderMockValue = {
  user: {
    id: 'usr_label_reads',
    organization_id: 'org_label_reads',
    access_scope_type: 'tenant' as const,
    access_scope_id: null,
  },
  scope: { tenant: { id: 'org_label_reads', label: 'Label Reads Tenant', rank: 2 as const } },
  capabilities: ['labels.read', 'label_design.read', 'label_design.write'],
};

function failResourceOnce(resource: string) {
  let failed = false;
  vi.spyOn(api, 'ui_list_resource_v1').mockImplementation((name, opts) => {
    if (name === resource && !failed) {
      failed = true;
      return Promise.reject(READ_FAILURE());
    }
    return REAL_UI_LIST_RESOURCE(name, opts);
  });
}

async function chooseScope(user: ReturnType<typeof userEvent.setup>, scope: 'client' | 'sender') {
  const select = await screen.findByLabelText(englishT('platformLabels.labelsModule.designPublishScope'));
  await user.selectOptions(select, scope);
}

function assetCatalogField() {
  return screen.getByText('Designer asset catalog').closest('.field') as HTMLElement;
}

beforeEach(() => {
  vi.spyOn(api, 'label_designer_get_field_catalog').mockResolvedValue({
    ok: true,
    value: {
      version: 1,
      fields: [{
        key: 'tracking_number',
        value_path: 'tracking_number',
        label_en: 'Tracking Number',
        label_ar: 'Tracking Number',
        group: 'Shipment',
        data_type: 'string',
        example: 'SYN000000001',
      }],
    },
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

type ReadCase = {
  read: string;
  arrange: () => void;
  open?: (user: ReturnType<typeof userEvent.setup>) => Promise<void>;
  title?: () => string;
};

const READ_CASES: ReadCase[] = [
  { read: 'designer asset catalog', arrange: () => { vi.spyOn(api, 'label_designer_list_assets').mockRejectedValueOnce(READ_FAILURE()); } },
  { read: 'designer field catalog', arrange: () => { vi.spyOn(api, 'label_designer_get_field_catalog').mockRejectedValueOnce(READ_FAILURE()); } },
  { read: 'effective configuration', arrange: () => { vi.spyOn(api, 'label_designer_get_effective_label_design').mockRejectedValueOnce(READ_FAILURE()); } },
  { read: 'preview shipments', arrange: () => failResourceOnce('shipment_directory') },
  { read: 'design drafts', arrange: () => { vi.spyOn(api, 'label_designer_list_drafts').mockRejectedValueOnce(READ_FAILURE()); } },
  {
    read: 'renderer readiness',
    arrange: () => { vi.spyOn(api, 'ui_label_renderer_readiness_v1').mockRejectedValueOnce(READ_FAILURE()); },
    title: () => englishT('platformLabels.labelRendererReadinessCard.rendererReadinessDidNot'),
  },
  { read: 'label types', arrange: () => failResourceOnce('lookup_values') },
  { read: 'client scopes', arrange: () => failResourceOnce('clients'), open: (user) => chooseScope(user, 'client') },
  { read: 'sender scopes', arrange: () => failResourceOnce('sender_summary'), open: (user) => chooseScope(user, 'sender') },
  { read: 'route run targets', arrange: () => failResourceOnce('route_run_directory') },
  {
    read: 'saved target labels',
    arrange: () => failResourceOnce('label_artifacts'),
    title: () => englishT('platformLabels.labelsModule.targetLabelFilesDid'),
  },
  {
    read: 'template directory',
    arrange: () => failResourceOnce('label_template_directory'),
    title: () => englishT('platformLabels.labelsModule.labelTemplateDirectoryDid'),
  },
  {
    read: 'print queue',
    arrange: () => failResourceOnce('label_jobs'),
    title: () => englishT('platformLabels.labelsModule.printQueueDidNot'),
  },
  {
    read: 'shipment labels',
    arrange: () => failResourceOnce('labels'),
    title: () => englishT('platformLabels.labelsModule.shipmentLabelsDidNot'),
  },
];

describe('Labels read failures', () => {
  it('shows no Retry action when every read succeeds', async () => {
    renderWithProviders(<LabelsModule />, { identity });
    await screen.findByTestId('label-design-composer');
    await waitFor(() => expect(assetCatalogField()).toHaveTextContent(/designer assets? available/));
    expect(screen.queryByRole('button', { name: en.common.retry })).toBeNull();
  });

  it.each(READ_CASES)('shows the error state with Retry for a failed $read read, then recovers', async ({ arrange, open, title }) => {
    arrange();
    const user = userEvent.setup();
    renderWithProviders(<LabelsModule />, { identity });
    if (open) await open(user);

    const retry = await screen.findByRole('button', { name: en.common.retry }, { timeout: 3000 });
    expect(screen.getAllByRole('button', { name: en.common.retry })).toHaveLength(1);
    const alert = retry.closest('[role="alert"]') as HTMLElement;
    expect(alert).toHaveTextContent(title ? title() : en.states.error.title);
    if (!title) expect(alert).toHaveTextContent(en.states.deferredLoadErrorHint);
    expect(alert).not.toHaveTextContent('synthetic read failure');

    await user.click(retry);
    await waitFor(() => expect(screen.queryByRole('button', { name: en.common.retry })).toBeNull());
  });

  it('replaces the asset count with the error state, and shows zero only after a successful empty read', async () => {
    vi.spyOn(api, 'label_designer_list_assets')
      .mockRejectedValueOnce(READ_FAILURE())
      .mockResolvedValue({ ok: true, assets: [] });
    const user = userEvent.setup();
    renderWithProviders(<LabelsModule />, { identity });

    await screen.findByTestId('label-design-composer');
    const retry = await within(assetCatalogField()).findByRole('button', { name: en.common.retry }, { timeout: 3000 });
    expect(assetCatalogField()).not.toHaveTextContent('0 designer assets available');

    await user.click(retry);
    await waitFor(() => expect(assetCatalogField()).toHaveTextContent('0 designer assets available'));
    expect(within(assetCatalogField()).queryByRole('alert')).toBeNull();
  });

  it('shows the failed asset read in Arabic', async () => {
    vi.spyOn(api, 'label_designer_list_assets').mockRejectedValueOnce(READ_FAILURE());
    renderWithProviders(<LabelsModule />, { identity, locale: 'ar' });

    const retry = await screen.findByRole('button', { name: ar.common.retry }, { timeout: 3000 });
    const alert = retry.closest('[role="alert"]') as HTMLElement;
    expect(alert).toHaveTextContent(ar.states.error.title);
    expect(alert).toHaveTextContent(ar.states.deferredLoadErrorHint);
  });
});
