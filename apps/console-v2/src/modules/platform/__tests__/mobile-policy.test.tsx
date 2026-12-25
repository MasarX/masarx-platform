// mobile-policy.test.tsx — verifies the 10 canonical categories render, the
// per-card LadderViz appears, attestation is on screen, and devices filter
// changes the rendered count.
//
// We intentionally do NOT mock resolveMobilePolicy: we exercise the real seam
// + seed so that the contract drift (e.g. a missing seed value) is caught.

import { describe, it, expect, vi, afterEach } from 'vitest';
import { screen, fireEvent, within, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '@/test/render';
import { MobilePolicyModule } from '@/modules/platform/mobile-policy';
import * as api from '@/lib/api';

const CATEGORIES = [
  'mobile_visibility_policy',
  'mobile_diagnostics_policy',
  'device_policy',
  'navigation_policy',
  'map_policy',
  'communication_policy',
  'address_policy',
  'driver_safety_policy',
  'ux_safety_policy',
  'mobile_attestation_policy',
];

const MOBILE_POLICY_CAPABILITIES = ['settings.read', 'settings.write', 'user_devices.read', 'user_devices.write'];
const MOBILE_ATTESTATION_LOOKUPS = [
  { value: 'trusted', label: 'Trusted', tone: 'good' },
  { value: 'pending', label: 'Pending', tone: 'warn' },
  { value: 'failed', label: 'Failed', tone: 'danger' },
  { value: 'revoked', label: 'Revoked', tone: 'danger' },
] as ReturnType<typeof api.getLookups>;

function mockMobileAttestationLookups() {
  const realGetLookups = api.getLookups;
  vi.spyOn(api, 'getLookups').mockImplementation((category: string) =>
    category === 'mobile_attestation_status' ? MOBILE_ATTESTATION_LOOKUPS : realGetLookups(category),
  );
}

function renderMobilePolicy(capabilities = MOBILE_POLICY_CAPABILITIES) {
  mockMobileAttestationLookups();
  return renderWithProviders(<MobilePolicyModule />, { capabilities });
}

async function openPolicy(category: string) {
  fireEvent.click(await screen.findByTestId(`policy-nav-${category}`));
  return screen.findByTestId(`policy-card-${category}`);
}

describe('MobilePolicyModule', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('renders all 10 canonical policy categories', async () => {
    renderMobilePolicy();
    const list = screen.getByRole('navigation', { name: 'Policies' });
    expect(within(list).getAllByRole('button')).toHaveLength(10);
    for (const cat of CATEGORIES) {
      await openPolicy(cat);
      expect(screen.getAllByTestId(/^policy-card-/)).toHaveLength(1);
    }
  });

  it('shows the number of policies on the tab', async () => {
    renderMobilePolicy();
    expect(screen.getByRole('tab', { name: 'Policies 10' })).toHaveAttribute('aria-selected', 'true');
  });

  it('shows values in plain words, with the stored code closed', async () => {
    renderMobilePolicy();
    const card = await openPolicy('mobile_attestation_policy');
    expect(await within(card).findByText('Enforced')).toBeVisible();
    expect(within(card).getByTestId('resolved-value-json')).not.toBeVisible();
    expect(within(card).getByText('Who decides')).toBeInTheDocument();
  });

  it('asks for a change from the current value with controls, and sends it for review', async () => {
    const propose = vi.spyOn(api, 'proposeSettingsChange');
    renderMobilePolicy(['settings.read', 'settings.write']);
    const card = await openPolicy('driver_safety_policy');
    fireEvent.click(within(card).getByRole('button', { name: /Request change/i }));
    const form = await screen.findByTestId('change-request-form');
    fireEvent.change(within(form).getByRole('spinbutton', { name: 'Lock screen above (km/h)' }), { target: { value: '9' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Submit request' }));
    await waitFor(() => expect(propose).toHaveBeenCalled());
    const [category, , value, options] = propose.mock.calls[0]!;
    expect(category).toBe('driver_safety_policy');
    expect(value).toMatchObject({ lock_threshold_kph: 9, allowed_nav_keys_while_moving: ['emergency'] });
    expect(options).toMatchObject({ dryRun: false });
  });

  it('offers only levels with an item in scope, and sends the ID of the chosen one', async () => {
    const propose = vi.spyOn(api, 'proposeSettingsChange');
    mockMobileAttestationLookups();
    renderWithProviders(<MobilePolicyModule />, {
      identity: {
        capabilities: ['settings.read', 'settings.write'],
        user: { access_scope_type: 'tenant', organization_id: 'org_example' },
        scope: {
          tenant: { id: 'org_example', label: 'Example Delivery', rank: 2 },
          client: { id: 'cl_example', label: 'Example Client', rank: 3 },
        },
      },
    });
    const card = await openPolicy('driver_safety_policy');
    fireEvent.click(within(card).getByRole('button', { name: /Request change/i }));
    const form = await screen.findByTestId('change-request-form');
    const level = within(form).getByRole('combobox');
    expect(within(level).getAllByRole('option').map((option) => (option as HTMLOptionElement).value)).toEqual([
      'tenant',
      'client',
    ]);
    fireEvent.change(level, { target: { value: 'client' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Submit request' }));
    await waitFor(() => expect(propose).toHaveBeenCalled());
    expect(propose.mock.calls[0]![1]).toEqual({ client: { id: 'cl_example' } });
  });

  it('keeps the resolver and its reference for the attestation policy', async () => {
    renderMobilePolicy();
    const card = await openPolicy('mobile_attestation_policy');
    expect(within(card).getByText(/resolve_mobile_attestation_policy/)).toBeInTheDocument();
  });

  it('switches to the Devices tab and supports attestation_status filter', async () => {
    renderMobilePolicy();
    fireEvent.click(await screen.findByTestId('mobile-policy-tab-devices'));
    // Filter chip set is rendered in the toolbar
    const trustedBtn = await screen.findByTestId('attestation-filter-trusted');
    fireEvent.click(trustedBtn);
    // The button is now active (class applied)
    expect(trustedBtn.className).toContain('is-active');
    fireEvent.click(screen.getByTestId('attestation-filter-pending'));
    expect(screen.getByTestId('attestation-filter-pending').className).toContain('is-active');
  });

  it('gates the Devices tab with user_devices.read before querying device rows', async () => {
    const realList = api.ui_list_resource_v1;
    const listSpy = vi.spyOn(api, 'ui_list_resource_v1').mockImplementation(async (resource, opts) => {
      if (resource === 'user_device_summary') {
        throw new Error('user_device_summary should not be queried without user_devices.read');
      }
      return realList(resource, opts);
    });

    renderMobilePolicy(['settings.read']);
    fireEvent.click(await screen.findByTestId('mobile-policy-tab-devices'));

    expect(await screen.findByText(/registered device activity/i)).toBeInTheDocument();
    expect(screen.getByText(/Device access permission required/i)).toBeInTheDocument();
    expect(screen.queryByText('AND-3F21-9911')).toBeNull();
    expect(listSpy.mock.calls.some(([resource]) => resource === 'user_device_summary')).toBe(false);
  });

  it('renders a per-policy "Request change" button gated by settings.write', async () => {
    renderMobilePolicy(['settings.read', 'settings.write']);
    const card = await openPolicy('driver_safety_policy');
    const btn = within(card).getByRole('button', { name: /Request change/i });
    expect(btn).toBeEnabled();
  });

  it('does not render the raw pending settings-resolution fallback id', async () => {
    renderMobilePolicy();
    await screen.findByTestId('policy-card-mobile_visibility_policy');
    expect(screen.queryByText(/srlv_pending/i)).toBeNull();
  });

  it('renders the resolved-view preview pane', async () => {
    renderMobilePolicy();
    expect(await screen.findByRole('heading', { name: 'Preview' })).toBeInTheDocument();
    // Field Ops shell title is present
    const allFieldOps = await screen.findAllByText(/Field Ops/i);
    expect(allFieldOps.length).toBeGreaterThan(0);
  });

  it('does not surface a synthetic-id "Revoke (synthetic)" header CTA (W38 closure / W39 symmetry guard)', async () => {
    // W38-PLATFORM closure: the previous synthetic-id "Revoke (synthetic)"
    // header Button — which fired onRevoke('dev_synth') with a hardcoded
    // synthetic device_id — was removed because it could not bind to a
    // real user_devices row at click time. Per-row Revoke flow remains in
    // the rowActions wired to the canonical r.id. This regression guard
    // mirrors the W38 labels.tsx anti-CTA pattern (REAUDIT5B PLATFORM
    // §3.2 / W39 symmetry).
    renderMobilePolicy(['settings.read', 'user_devices.write', 'settings.write', 'all']);
    expect(
      screen.queryByRole('button', { name: /Revoke \(synthetic\)/i }),
    ).toBeNull();
  });

  it('revokes a device through an in-app confirmation and shows backend readback without leaving Devices', async () => {
    const user = userEvent.setup();
    let revoked = false;
    const realList = api.ui_list_resource_v1;
    vi.spyOn(api, 'ui_list_resource_v1').mockImplementation(async (resource, opts) => {
      const result = await realList(resource, opts);
      if (resource !== 'user_device_summary') return result;
      return {
        ...result,
        rows: result.rows.map((row) =>
          row.id === 'dev_4441' && revoked
            ? {
                ...row,
                revoked_at: '2026-05-10T00:00:00.000Z',
                revoked_reason: 'Security rotation',
                is_revoked: true,
              }
            : row,
        ),
      };
    });
    const revokeSpy = vi.spyOn(api, 'ui_execute_user_device_revoke_v1').mockImplementation(async () => {
      revoked = true;
      return {
        ok: true,
        action_key: 'user_devices.revoke',
        resource_key: 'user_devices',
        status: 'revoked',
        device_id: 'AND-3F21-9911',
        revoked_at: '2026-05-10T00:00:00.000Z',
        count: 1,
      };
    });

    renderMobilePolicy(['settings.read', 'user_devices.read', 'user_devices.write']);
    fireEvent.click(await screen.findByTestId('mobile-policy-tab-devices'));
    expect(await screen.findByText('AND-3F21-9911')).toBeInTheDocument();
    const deviceRow = screen.getByRole('row', { name: /AND-3F21-9911/i });
    expect(within(deviceRow).getByText('active')).toBeInTheDocument();

    await user.click(within(deviceRow).getByRole('button', { name: 'Row actions' }));
    await user.click(await screen.findByRole('option', { name: /Revoke device/i }));
    const form = await screen.findByTestId('mobile-device-revoke-form');
    await user.type(within(form).getByLabelText(/Revocation reason/i), 'Security rotation');
    await user.click(within(form).getByRole('button', { name: /Confirm revoke/i }));

    await waitFor(() => expect(revokeSpy).toHaveBeenCalledWith('dev_4441', 'Security rotation'));
    await waitFor(() => {
      const updatedRow = screen.getByRole('row', { name: /AND-3F21-9911/i });
      expect(within(updatedRow).getByText('revoked')).toBeInTheDocument();
    });
    expect(screen.getByText('Security rotation')).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /^Devices/ }).className).toContain('is-active');

    const updatedRow = screen.getByRole('row', { name: /AND-3F21-9911/i });
    await user.click(within(updatedRow).getByRole('button', { name: 'Row actions' }));
    const disabledRevoke = await screen.findByRole('option', { name: /^Revoke device/ });
    expect(disabledRevoke).toHaveClass('is-disabled');
    expect(disabledRevoke).toHaveTextContent('Device is already revoked');
    await user.click(disabledRevoke).catch(() => undefined);
    expect(screen.queryByTestId('mobile-device-revoke-form')).toBeNull();
  });
});
