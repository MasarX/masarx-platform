// labels-read-errors.test.tsx: every Labels read that fails shows the shared
// error state with a Retry action, and a retry that succeeds recovers (issue #1617).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '@/test/render';
import { LabelsModule } from '@/modules/platform/labels';
import * as api from '@/lib/api';
import { englishT } from '@/lib/i18n';
import { getConsoleCatalog, translateCatalog } from '@/lib/i18n-catalog';
import type { IdentityProviderMockValue } from '@/lib/identity';

const REAL_UI_LIST_RESOURCE = api.ui_list_resource_v1;
const READ_FAILURE = () => new Error('synthetic read failure');
const RETRY = englishT('common.retry');
const arabicT = (key: string) => translateCatalog(getConsoleCatalog('ar'), key);
// A failed list read keeps failing until the test clicks Retry, as a real outage
// would; the 2 s live refresh for the seeded queued print job would otherwise
// consume a one-time failure and recover before the error state is seen.
let listReadsRecovered = false;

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

function failResourceUntilRetry(resource: string) {
  vi.spyOn(api, 'ui_list_resource_v1').mockImplementation((name, opts) => {
    if (name === resource && !listReadsRecovered) return Promise.reject(READ_FAILURE());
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
  listReadsRecovered = false;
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

async function openTab(user: ReturnType<typeof userEvent.setup>, id: string) {
  await user.click(await screen.findByTestId(`labels-tab-${id}`));
}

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
  { read: 'preview shipments', arrange: () => failResourceUntilRetry('shipment_directory') },
  { read: 'design drafts', arrange: () => { vi.spyOn(api, 'label_designer_list_drafts').mockRejectedValueOnce(READ_FAILURE()); } },
  {
    read: 'renderer readiness',
    arrange: () => { vi.spyOn(api, 'ui_label_renderer_readiness_v1').mockRejectedValueOnce(READ_FAILURE()); },
    title: () => englishT('platformLabels.labelRendererReadinessCard.rendererReadinessDidNot'),
  },
  { read: 'label types', arrange: () => failResourceUntilRetry('lookup_values') },
  { read: 'client scopes', arrange: () => failResourceUntilRetry('clients'), open: (user) => chooseScope(user, 'client') },
  { read: 'sender scopes', arrange: () => failResourceUntilRetry('sender_summary'), open: (user) => chooseScope(user, 'sender') },
  { read: 'route run targets', arrange: () => failResourceUntilRetry('route_run_directory'), open: (user) => openTab(user, 'targets') },
  {
    read: 'saved target labels',
    arrange: () => failResourceUntilRetry('label_artifacts'),
    open: (user) => openTab(user, 'targets'),
    title: () => englishT('platformLabels.labelsModule.targetLabelFilesDid'),
  },
  {
    read: 'template directory',
    arrange: () => failResourceUntilRetry('label_template_directory'),
    open: (user) => openTab(user, 'templates'),
    title: () => englishT('platformLabels.labelsModule.labelTemplateDirectoryDid'),
  },
  {
    read: 'print queue',
    arrange: () => failResourceUntilRetry('label_jobs'),
    open: (user) => openTab(user, 'queue'),
    title: () => englishT('platformLabels.labelsModule.printQueueDidNot'),
  },
  {
    read: 'shipment labels',
    arrange: () => failResourceUntilRetry('labels'),
    open: (user) => openTab(user, 'queue'),
    title: () => englishT('platformLabels.labelsModule.shipmentLabelsDidNot'),
  },
];

describe('Labels read failures', () => {
  it('shows no Retry action when every read succeeds', async () => {
    renderWithProviders(<LabelsModule />, { identity });
    await screen.findByTestId('label-design-composer');
    await waitFor(() => expect(assetCatalogField()).toHaveTextContent(/designer assets? available/));
    expect(screen.queryByRole('button', { name: RETRY })).toBeNull();
  });

  it.each(READ_CASES)('shows the error state with Retry for a failed $read read, then recovers', async ({ arrange, open, title }) => {
    arrange();
    const user = userEvent.setup();
    renderWithProviders(<LabelsModule />, { identity });
    if (open) await open(user);

    const retry = await screen.findByRole('button', { name: RETRY }, { timeout: 3000 });
    expect(screen.getAllByRole('button', { name: RETRY })).toHaveLength(1);
    const alert = retry.closest('[role="alert"]') as HTMLElement;
    expect(alert).toHaveTextContent(title ? title() : englishT('states.error.title'));
    if (!title) expect(alert).toHaveTextContent(englishT('states.deferredLoadErrorHint'));
    expect(alert).not.toHaveTextContent('synthetic read failure');

    listReadsRecovered = true;
    await user.click(retry);
    await waitFor(() => expect(screen.queryByRole('button', { name: RETRY })).toBeNull());
  });

  it('replaces the asset count with the error state, and shows zero only after a successful empty read', async () => {
    vi.spyOn(api, 'label_designer_list_assets')
      .mockRejectedValueOnce(READ_FAILURE())
      .mockResolvedValue({ ok: true, assets: [] });
    const user = userEvent.setup();
    renderWithProviders(<LabelsModule />, { identity });

    await screen.findByTestId('label-design-composer');
    const retry = await within(assetCatalogField()).findByRole('button', { name: RETRY }, { timeout: 3000 });
    expect(assetCatalogField()).not.toHaveTextContent('0 designer assets available');

    await user.click(retry);
    await waitFor(() => expect(assetCatalogField()).toHaveTextContent('0 designer assets available'));
    expect(within(assetCatalogField()).queryByRole('alert')).toBeNull();
  });

  it('shows the failed asset read in Arabic', async () => {
    vi.spyOn(api, 'label_designer_list_assets').mockRejectedValueOnce(READ_FAILURE());
    renderWithProviders(<LabelsModule />, { identity, locale: 'ar' });

    // The Arabic catalog has its own copy for each string, so the test cannot pass on English text.
    for (const key of ['common.retry', 'states.error.title', 'states.deferredLoadErrorHint']) {
      expect(arabicT(key)).not.toBe(englishT(key));
    }
    const retry = await screen.findByRole('button', { name: arabicT('common.retry') }, { timeout: 3000 });
    const alert = retry.closest('[role="alert"]') as HTMLElement;
    expect(alert).toHaveTextContent(arabicT('states.error.title'));
    expect(alert).toHaveTextContent(arabicT('states.deferredLoadErrorHint'));
  });
});
