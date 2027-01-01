import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { renderWithProviders } from '@/test/render';
import { findUntranslated } from '@/test/helpers/untranslated';
import * as ds from '@/lib/data-source';
import * as hierarchy from '@/lib/data-source/settings-hierarchy';
import type { OrganizationSettingRow } from '@/lib/api';
import ar from '@/lib/seed-raw/i18n/areas/ar/platform-organization-settings';
import { OrganizationSettingsModule } from '../organization-settings';

const READ = vi.spyOn(ds, 'readOrganizationSettings');
const APPLY = vi.spyOn(ds, 'applySettingsValue');
const RESET = vi.spyOn(ds, 'resetOrganizationSetting');
const HIERARCHY = vi.spyOn(hierarchy, 'readOrganizationSettingsHierarchy');
const GOVERN = vi.spyOn(hierarchy, 'governEffectiveSetting');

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
    capabilities: ['settings.read', 'settings.write', 'system.write'],
    ...options,
  });
}

beforeEach(() => {
  READ.mockReset();
  APPLY.mockReset().mockResolvedValue({ ok: true } as never);
  RESET.mockReset().mockResolvedValue(undefined);
  GOVERN.mockReset().mockResolvedValue(undefined);
  HIERARCHY.mockReset().mockResolvedValue({});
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

  const lockedHierarchy = {
    tenant_currency: {
      target_node_id: 'org-1',
      lineage: [
        {
          node_id: 'platform',
          node_type: 'platform',
          layer: 'system',
          depth: 1,
          label_en: 'Platform',
          label_ar: 'المنصة',
          has_value: true,
          is_locked: true,
          is_pinned: true,
        },
        {
          node_id: 'org-1',
          node_type: 'org',
          layer: 'org',
          depth: 0,
          label_en: 'Organization',
          label_ar: 'المؤسسة',
          has_value: true,
          is_locked: false,
          is_pinned: false,
        },
      ],
      winning_node_id: 'platform',
      winning_layer: 'system',
      inherited: true,
      locked: true,
      lock_node_id: 'platform',
      lock_layer: 'system',
      pinned: true,
      pin_node_id: 'platform',
      pin_layer: 'system',
      can_override: false,
      can_reset: false,
      can_govern: false,
    },
  };

  it('shows the server-provided hierarchy lineage and lock state', async () => {
    READ.mockResolvedValue([row('tenant_currency', { value: { iso_code: 'SAR' } })]);
    HIERARCHY.mockResolvedValue(lockedHierarchy);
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
    HIERARCHY.mockResolvedValue(lockedHierarchy);
    open('regional', { locale: 'ar' });
    const path = await screen.findByTestId('organization-setting-inheritance');
    expect(within(path).getByText('تخضع التغييرات لمستوى المنصة.')).toBeInTheDocument();
    expect(findUntranslated(path, [])).toEqual([]);
  });

  it.each([true, false])('removes a local pin and preserves lock state %s', async (isLocked) => {
    READ.mockResolvedValue([row('tenant_currency')]);
    const parent = lockedHierarchy.tenant_currency;
    HIERARCHY.mockResolvedValue({
      tenant_currency: {
        ...parent,
        can_govern: true,
        inherited: false,
        winning_node_id: 'org-1',
        lock_node_id: 'org-1',
        pin_node_id: 'org-1',
        lineage: [{ ...parent.lineage[1], is_locked: isLocked, is_pinned: true }],
      },
    });
    open('regional', { locale: 'en' });
    fireEvent.click(await screen.findByRole('button', { name: 'Unpin value' }));
    await waitFor(() =>
      expect(GOVERN).toHaveBeenCalledWith('tenant_currency', 'org-1', isLocked, false, undefined),
    );
  });
});
