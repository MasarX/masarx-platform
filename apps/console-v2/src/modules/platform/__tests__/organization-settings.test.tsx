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
const LIST = vi.spyOn(ds, 'ui_list_resource_v1');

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
  LIST.mockReset().mockResolvedValue({ rows: [], total: 0 });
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
    open('regional');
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

  it('shows verified domains and SAML/OIDC connection registries in sign-in settings', async () => {
    READ.mockResolvedValue([row('organization_sign_in_policy', { value: { allowed_email_domains: [] } })]);
    open('sign_in');
    expect(await screen.findByText('Verified domains')).toBeInTheDocument();
    expect(screen.getByText('Enterprise SSO connections')).toBeInTheDocument();
    expect(await screen.findByText('No verified domains yet.')).toBeInTheDocument();
    expect(await screen.findByText('No Enterprise SSO connections yet.')).toBeInTheDocument();
    expect(LIST).toHaveBeenCalledWith(
      'verified_domains',
      expect.objectContaining({ filter: { organization_id: expect.any(String) } }),
    );
    expect(LIST).toHaveBeenCalledWith(
      'enterprise_identity_connections',
      expect.objectContaining({ filter: { organization_id: expect.any(String) } }),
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

  it('renders DNS, HTTPS and both provider protocols in Arabic sign-in settings', async () => {
    READ.mockResolvedValue([]);
    LIST.mockImplementation(async (key) => {
      const rows =
        key === 'verified_domains'
          ? [
              { domain: 'one.example', verification_method: 'dns_txt', status: 'verified' },
              { domain: 'two.example', verification_method: 'http_well_known', status: 'pending' },
            ]
          : [
              { display_name: 'One', protocol: 'saml_2_0', status: 'active', enabled: true },
              { display_name: 'Two', protocol: 'oidc', status: 'draft', enabled: false },
            ];
      return { rows, total: rows.length };
    });
    open('sign_in', { locale: 'ar' });
    const { methods, protocols, statuses } = ar.platformOrganizationSettings.identity;
    for (const label of [
      ...Object.values(methods),
      ...Object.values(protocols),
      statuses.verified,
      statuses.draft,
    ]) {
      expect(await screen.findByText(label)).toBeInTheDocument();
    }
    expect(document.documentElement.dir).toBe('rtl');
  });
});
