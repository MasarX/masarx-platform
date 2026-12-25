import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import * as api from '@/lib/api';
import ar from '@/lib/seed-raw/i18n/areas/ar/organization-profile';
import { OrganizationProfileForm } from '@/modules/platform/organization-profile-form';
import { renderWithProviders } from '@/test/render';
import { findUntranslated } from '@/test/helpers/untranslated';

const profile: api.OrganizationProfile = {
  id: 'org_1',
  name: 'Rashed Logistics',
  timezone: 'Asia/Riyadh',
  locale: 'ar-SA',
  primary_color: '#0f766e',
  secondary_color: '',
  logo: { artifact_id: 'art_1', file_name: 'old.png', mime_type: 'image/png' },
};
const editor = { capabilities: ['organizations.read', 'organizations.write'] };
const saveButton = () => screen.getByRole('button', { name: /^Save/ });

describe('OrganizationProfileForm', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(api, 'ui_read_organization_profile_v1').mockResolvedValue(profile);
    vi.spyOn(api, 'ui_get_organization_logo_url_v1').mockResolvedValue('https://files.example.test/logo');
  });

  it('shows the saved profile, without a time zone field', async () => {
    renderWithProviders(<OrganizationProfileForm organizationId="org_1" />, editor);
    expect(await screen.findByLabelText('Name')).toHaveValue('Rashed Logistics');
    expect(screen.getByLabelText('Language')).toHaveValue('ar');
    expect(screen.getByLabelText('Primary color')).toHaveValue('#0f766e');
    expect(await screen.findByAltText('Logo preview')).toHaveAttribute(
      'src',
      'https://files.example.test/logo',
    );
    expect(screen.queryByText(/time ?zone/i)).not.toBeInTheDocument();
    expect(saveButton()).toBeDisabled();
  });

  it('saves only what changed and then has nothing left to save', async () => {
    const user = userEvent.setup();
    const onSaved = vi.fn();
    const saved = { ...profile, name: 'Rashed Group', locale: 'en', secondary_color: '#1D4ED8' };
    const save = vi.spyOn(api, 'ui_update_organization_profile_v1').mockResolvedValue(saved);
    renderWithProviders(<OrganizationProfileForm organizationId="org_1" onSaved={onSaved} />, editor);
    const name = await screen.findByLabelText('Name');
    await user.clear(name);
    expect(screen.getByText('Enter a name.')).toBeInTheDocument();
    expect(saveButton()).toBeDisabled();
    await user.type(name, 'Rashed Group');
    await user.selectOptions(screen.getByLabelText('Language'), 'en');
    await user.type(screen.getByLabelText('Secondary color'), '#1D4ED8');
    // The name has a character the backend refuses in file names.
    await user.upload(
      screen.getByLabelText('Logo'),
      new File(['logo'], 'new logo.png', { type: 'image/png' }),
    );
    await waitFor(() =>
      expect(screen.getByAltText('Logo preview')).toHaveAttribute(
        'src',
        `data:image/png;base64,${btoa('logo')}`,
      ),
    );
    await user.click(saveButton());

    await waitFor(() => expect(onSaved).toHaveBeenCalledWith(saved));
    expect(save).toHaveBeenCalledWith({
      organization_id: 'org_1',
      name: 'Rashed Group',
      locale: 'en',
      secondary_color: '#1D4ED8',
      logo: { file_name: 'new_logo.png', content_type: 'image/png', file_base64: btoa('logo') },
    });
    expect(screen.getByLabelText('Name')).toHaveValue('Rashed Group');
    expect(saveButton()).toBeDisabled();
  });

  it('refuses a wrong colour, file type and file size', async () => {
    renderWithProviders(<OrganizationProfileForm organizationId="org_1" />, editor);
    fireEvent.change(await screen.findByLabelText('Primary color'), { target: { value: 'green' } });
    expect(screen.getByLabelText('Primary color')).toHaveAccessibleDescription(/#0F766E/);
    expect(saveButton()).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Primary color'), { target: { value: '#112233' } });
    expect(saveButton()).toBeEnabled();

    const logo = screen.getByLabelText('Logo');
    fireEvent.change(logo, { target: { files: [new File(['<svg/>'], 'a.svg', { type: 'image/svg+xml' })] } });
    expect(await screen.findByText('Choose a PNG, JPEG or WebP image.')).toBeInTheDocument();
    expect(saveButton()).toBeDisabled();
    const large = new File(['x'], 'a.png', { type: 'image/png' });
    Object.defineProperty(large, 'size', { value: 5 * 1024 * 1024 + 1 });
    fireEvent.change(logo, { target: { files: [large] } });
    expect(await screen.findByText('Choose an image up to 5 MB.')).toBeInTheDocument();
    expect(saveButton()).toBeDisabled();
  });

  it.each([
    ['organization_profile_update_failed', 'The profile was not saved. Try again.'],
    ['organization_profile_forbidden', 'You cannot change this organization.'],
    ['organization_profile_update_unconfirmed', /could not confirm the save/],
  ])('keeps the edit and explains %s', async (code, message) => {
    const user = userEvent.setup();
    vi.spyOn(api, 'ui_update_organization_profile_v1').mockRejectedValue(new Error(code));
    renderWithProviders(<OrganizationProfileForm organizationId="org_1" />, editor);
    await user.type(await screen.findByLabelText('Name'), ' 2');
    await user.click(saveButton());
    expect(await screen.findByRole('alert')).toHaveTextContent(message);
    expect(screen.getByLabelText('Name')).toHaveValue('Rashed Logistics 2');
    expect(saveButton()).toBeEnabled();
  });

  it('offers a retry when the profile cannot load', async () => {
    vi.mocked(api.ui_read_organization_profile_v1).mockRejectedValue(
      new Error('organization_profile_failed'),
    );
    renderWithProviders(<OrganizationProfileForm organizationId="org_1" />, editor);
    expect(await screen.findByText('The profile could not load.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /retry/i })).toBeEnabled();
  });

  it('shows readers the values, with saving locked and the reason given', async () => {
    vi.spyOn(api, 'ui_get_resource_v1').mockResolvedValue({
      id: 'org_1',
      name: 'Rashed Logistics',
      locale: 'en-US',
    });
    renderWithProviders(<OrganizationProfileForm organizationId="org_1" />, {
      capabilities: ['organizations.read'],
    });
    expect(await screen.findByLabelText('Name')).toBeDisabled();
    expect(screen.getByLabelText('Language')).toHaveValue('en');
    expect(saveButton()).toBeDisabled();
    expect(saveButton().querySelector('.cap-lock')).toBeInTheDocument();
    expect(api.ui_read_organization_profile_v1).not.toHaveBeenCalled();
  });

  it('is fully Arabic', async () => {
    renderWithProviders(<OrganizationProfileForm organizationId="org_1" onCancel={() => {}} />, {
      ...editor,
      locale: 'ar',
    });
    await screen.findByLabelText(ar.organizationProfile.name);
    const labels = screen
      .getByTestId('organization-profile-form')
      .querySelectorAll<HTMLElement>('label, option, button');
    expect(labels.length).toBeGreaterThan(6);
    for (const label of labels) expect(findUntranslated(label)).toEqual([]);
  });
});

describe('organization profile in seed mode', () => {
  it('saves and reads back the change and the logo', async () => {
    vi.restoreAllMocks();
    const before = await api.ui_read_organization_profile_v1('org_swift');
    const saved = await api.ui_update_organization_profile_v1({
      organization_id: 'org_swift',
      secondary_color: '#123456',
      logo: { file_name: 'logo.png', content_type: 'image/png', file_base64: 'AAAA' },
    });
    expect(saved).toMatchObject({
      name: before.name,
      secondary_color: '#123456',
      logo: { file_name: 'logo.png' },
    });
    await expect(api.ui_read_organization_profile_v1('org_swift')).resolves.toEqual(saved);
    await expect(api.ui_get_organization_logo_url_v1('org_swift')).resolves.toBe(
      'data:image/png;base64,AAAA',
    );
  });
});
