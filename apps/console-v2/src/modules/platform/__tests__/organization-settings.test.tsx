import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { renderWithProviders } from '@/test/render';
import { findUntranslated } from '@/test/helpers/untranslated';
import * as ds from '@/lib/data-source';
import type { OrganizationSettingRow } from '@/lib/api';
import ar from '@/lib/seed-raw/i18n/areas/ar/platform-organization-settings';
import { OrganizationSettingsModule } from '../organization-settings';

const READ = vi.spyOn(ds, 'readOrganizationSettings');
const APPLY = vi.spyOn(ds, 'applySettingsValue');
const RESET = vi.spyOn(ds, 'resetOrganizationSetting');
const RPC = vi.spyOn(ds, 'liveRpc');

const row = (category: string, over: Partial<OrganizationSettingRow> = {}): OrganizationSettingRow => ({
  category,
  requires_approval: false,
  can_change: true,
  in_force: 'global',
  value: null,
  own_value: null,
  platform_value: {},
  value_redacted: false,
  updated_at: null,
  ...over,
});

function open(section: string, options: { locale?: 'ar' | 'en'; capabilities?: string[] } = {}) {
  window.history.pushState(null, '', `/platform/organization-settings?section=${section}`);
  return renderWithProviders(<OrganizationSettingsModule />, {
    locale: 'en',
    capabilities: ['settings.read', 'settings.write', 'system.write'],
    ...options,
  });
}

beforeEach(() => {
  READ.mockReset();
  APPLY.mockReset().mockResolvedValue({ ok: true } as never);
  RESET.mockReset().mockResolvedValue(undefined);
  RPC.mockReset().mockResolvedValue({ data: [] });
});

describe('OrganizationSettingsModule', () => {
  it('says when a person may not view settings', async () => {
    open('regional', { capabilities: [] });
    expect(await screen.findByText(/do not have access|no access|permission/i)).toBeInTheDocument();
    expect(READ).not.toHaveBeenCalled();
  });

  it('shows whether a value is the platform default or the organization’s own', async () => {
    READ.mockResolvedValue([
      row('tenant_currency', { value: { iso_code: 'SAR' }, platform_value: { iso_code: 'SAR' } }),
      row('tenant_default_timezone', {
        in_force: 'tenant',
        value: { iana: 'Asia/Dubai' },
        own_value: { iana: 'Asia/Dubai' },
        platform_value: { iana: 'Asia/Riyadh' },
      }),
    ]);
    open('regional', { locale: 'en' });
    const currency = await screen.findByTestId('organization-setting-tenant_currency');
    expect(within(currency).getByText('Platform default')).toBeInTheDocument();
    expect(within(currency).queryByRole('button', { name: 'Use platform default' })).toBeNull();
    const zone = screen.getByTestId('organization-setting-tenant_default_timezone');
    expect(within(zone).getByText('Your value')).toBeInTheDocument();

    fireEvent.click(within(zone).getByRole('button', { name: 'Use platform default' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Use platform default' }));
    await waitFor(() => expect(RESET).toHaveBeenCalledWith('tenant_default_timezone', undefined));
  });

  it('saves email domains as a clean list for the organization and blocks a malformed one', async () => {
    READ.mockResolvedValue([row('organization_sign_in_policy', { value: { allowed_email_domains: [] } })]);
    open('sign_in');
    fireEvent.click(await screen.findByRole('button', { name: 'Change Who can join' }));
    const field = screen.getByLabelText('Allowed email domains');
    const save = screen.getByRole('button', { name: 'Save' });
    expect(save).toBeDisabled();
    fireEvent.change(field, { target: { value: 'not a domain' } });
    expect(field).toHaveAttribute('aria-invalid', 'true');
    expect(save).toBeDisabled();
    fireEvent.change(field, { target: { value: '@Example.com\nexample.org, example.com' } });
    fireEvent.click(save);
    await waitFor(() =>
      expect(APPLY).toHaveBeenCalledWith(
        'organization_sign_in_policy',
        { tenant: { id: expect.any(String) } },
        { allowed_email_domains: ['example.com', 'example.org'] },
        { justification: undefined },
      ),
    );
  });

  it('keeps the form open with a plain reason when the server refuses', async () => {
    APPLY.mockRejectedValue(new Error('organization_setting:invalid_email_domain'));
    READ.mockResolvedValue([row('organization_sign_in_policy', { value: { allowed_email_domains: [] } })]);
    open('sign_in');
    fireEvent.click(await screen.findByRole('button', { name: 'Change Who can join' }));
    fireEvent.change(screen.getByLabelText('Allowed email domains'), { target: { value: 'example.com' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Enter domains only');
    expect(screen.getByLabelText('Allowed email domains')).toHaveValue('example.com');
  });

  it('asks for approval where needed and locks what a person may not change', async () => {
    READ.mockResolvedValue([
      row('shipment_created_notification_policy', {
        requires_approval: true,
        in_force: 'tenant',
        value: { enabled: true },
      }),
      row('alert_dispatch_policy', { can_change: false, value: { version: 1 } }),
    ]);
    open('notifications');
    const message = await screen.findByTestId('organization-setting-shipment_created_notification_policy');
    expect(within(message).getByText('Needs approval')).toBeInTheDocument();
    expect(within(message).getByRole('button', { name: /^Request a change/ })).toBeEnabled();
    expect(within(message).queryByRole('button', { name: 'Use platform default' })).toBeNull();
    const alerts = screen.getByTestId('organization-setting-alert_dispatch_policy');
    expect(within(alerts).getByRole('button', { name: /^Change/ })).toBeDisabled();
  });

  it('is fully in Arabic', async () => {
    READ.mockResolvedValue([row('organization_sign_in_policy', { value: { allowed_email_domains: [] } })]);
    open('sign_in', { locale: 'ar' });
    const text = await screen.findByText(ar.platformOrganizationSettings.anyDomain);
    expect(findUntranslated(text.closest('.page')!, [])).toEqual([]);
  });

  const local = { node_id: 'org-1', layer: 'org', has_value: true, is_locked: false, is_pinned: false };
  const target = { p_target_node_id: local.node_id, p_expected_version_id: 'v1' };
  const own = {
    category: 'tenant_currency',
    target_node_id: local.node_id,
    settings_version_id: 'v1',
    schema_version: 1,
    value: { iso_code: 'AED' },
    value_redacted: false,
    lineage: [local],
    winning_node_id: local.node_id,
    inherited: false,
    locked: false,
    lock_node_id: null,
    can_override: true,
    can_reset: true,
    can_govern: true,
  };
  const parent = {
    ...own,
    winning_node_id: 'platform',
    inherited: true,
    locked: true,
    lock_node_id: 'platform',
    can_override: false,
    can_reset: false,
    can_govern: false,
    lineage: [
      local,
      {
        ...local,
        node_id: 'platform',
        layer: 'system',
        label_en: 'Platform',
        label_ar: 'المنصة',
        is_locked: true,
        is_pinned: true,
      },
    ],
  };

  it('shows the server-provided hierarchy lineage and lock state', async () => {
    READ.mockResolvedValue([row('tenant_currency', { value: { iso_code: 'SAR' } })]);
    RPC.mockResolvedValue({ data: [parent] });
    open('regional', { locale: 'en' });
    const card = await screen.findByTestId('organization-setting-tenant_currency');
    expect(within(card).getByTestId('organization-setting-inheritance')).toBeInTheDocument();
    expect(within(card).getAllByText('Pinned').length).toBeGreaterThan(0);
    expect(within(card).getByText(/Changes are governed by the Platform level/)).toBeInTheDocument();
    expect(within(card).getByRole('button', { name: /^Change/ })).toBeDisabled();
    expect(within(card).queryByRole('button', { name: 'Unpin value' })).toBeNull();
  });

  it('uses the Arabic name of the governing parent', async () => {
    READ.mockResolvedValue([row('tenant_currency')]);
    RPC.mockResolvedValue({ data: [parent] });
    open('regional', { locale: 'ar' });
    const path = await screen.findByTestId('organization-setting-inheritance');
    expect(within(path).getByText('تخضع التغييرات لمستوى المنصة.')).toBeInTheDocument();
    expect(findUntranslated(path, [])).toEqual([]);
  });

  it.each([true, false])('removes a local pin and preserves lock state %s', async (isLocked) => {
    READ.mockResolvedValue([row('tenant_currency', { value: { iso_code: 'SAR' } })]);
    const lineage = [{ ...local, is_locked: isLocked, is_pinned: true }];
    RPC.mockResolvedValue({ data: [{ ...own, locked: true, lock_node_id: local.node_id, lineage }] });
    open('regional');
    expect(await screen.findByText(/\(AED\)/)).toBeInTheDocument();
    expect(screen.queryByText(/\(SAR\)/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Unpin value' }));
    await waitFor(() =>
      expect(RPC).toHaveBeenCalledWith('effective_setting_governance_v1', {
        p_category: 'tenant_currency',
        ...target,
        p_is_locked: isLocked,
        p_is_pinned: false,
      }),
    );
  });

  it('never substitutes a visible legacy value for a hidden winner', async () => {
    READ.mockResolvedValue([row('tenant_currency', { value: { iso_code: 'SAR' } })]);
    RPC.mockResolvedValue({ data: [{ ...own, value_redacted: true }] });
    open('regional');
    expect(await screen.findByText(/hidden for your role/)).toBeInTheDocument();
    expect(screen.queryByText(/SAR|AED/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Pin value' })).toBeNull();
    expect(screen.getByRole('button', { name: /^Change/ })).toBeDisabled();
  });

  it.each(['reset', 'override'])('keeps the original version on %s after a refresh', async (action) => {
    const reset = action === 'reset';
    const category = reset ? own.category : 'alert_dispatch_policy';
    const initial = reset ? own : { ...own, category, value: { limit: 1 } };
    const value = reset ? { iso_code: 'SAR' } : { limit: 2 };
    const target_node_id = reset ? local.node_id : 'org-2';
    const refreshed = { data: [{ ...initial, target_node_id, settings_version_id: 'v2', value }] };
    READ.mockResolvedValue([row(category)]);
    RPC.mockResolvedValueOnce({ data: [initial] })
      .mockResolvedValueOnce(refreshed)
      .mockRejectedValueOnce(new Error('organization_setting:version_changed'))
      .mockResolvedValue(refreshed);
    const { queryClient } = open(reset ? 'regional' : 'notifications');
    fireEvent.click(await screen.findByRole('button', { name: reset ? 'Remove override' : /^Change/ }));
    const dialog = within(await screen.findByRole('dialog'));
    if (!reset) fireEvent.change(dialog.getByRole('spinbutton'), { target: { value: '3' } });
    await queryClient.invalidateQueries({ queryKey: ['organization_settings'] });
    await screen.findByText(reset ? /\(SAR\)/ : '2', { selector: 'bdi' });
    fireEvent.click(dialog.getByRole('button', { name: reset ? 'Remove override' : 'Apply active' }));
    await waitFor(() => expect(RPC).toHaveBeenCalledTimes(4));
    expect(RPC.mock.calls[2]).toEqual([
      `effective_setting_${action}_v1`,
      {
        p_category: category,
        ...target,
        ...(!reset && { p_value: { limit: 3 }, p_schema_version: 1, p_change_reason: '' }),
      },
    ]);
    expect(APPLY).not.toHaveBeenCalled();
    expect(RESET).not.toHaveBeenCalled();
  });

  it('edits, saves and resets the displayed version, reading back each change', async () => {
    const category = 'organization_sign_in_policy';
    const value = (domain: string) => ({ allowed_email_domains: [domain] });
    READ.mockResolvedValue([row(category, { value: value('legacy.test') })]);
    RPC.mockResolvedValueOnce({ data: [{ ...own, category, value: value('first.test') }] })
      .mockResolvedValueOnce({ data: [{ settings_version_id: 'v2' }] })
      .mockResolvedValueOnce({
        data: [{ ...own, category, settings_version_id: 'v2', value: value('saved.test') }],
      })
      .mockResolvedValueOnce({ data: { outcome: 'removed' } })
      .mockResolvedValue({ data: [{ ...parent, category, value: value('parent.test') }] });
    open('sign_in');
    fireEvent.click(await screen.findByRole('button', { name: 'Change Who can join' }));
    fireEvent.change(screen.getByDisplayValue('first.test'), { target: { value: 'saved.test' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('saved.test', { selector: 'bdi' })).toBeInTheDocument();
    expect(RPC).toHaveBeenCalledWith('effective_setting_override_v1', {
      p_category: category,
      ...target,
      p_value: value('saved.test'),
      p_schema_version: 1,
    });
    const reset = { name: 'Remove override' };
    fireEvent.click(screen.getByRole('button', reset));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', reset));
    expect(await screen.findByText('parent.test')).toBeInTheDocument();
    expect(RPC).toHaveBeenCalledWith('effective_setting_reset_v1', {
      p_category: category,
      p_target_node_id: 'org-1',
      p_expected_version_id: 'v2',
    });
    expect(APPLY).not.toHaveBeenCalled();
    expect(RESET).not.toHaveBeenCalled();
  });
});
