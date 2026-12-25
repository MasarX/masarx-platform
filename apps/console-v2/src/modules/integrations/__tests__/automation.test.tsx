// automation.test.tsx: the automation marketplace in demo mode, in both languages.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { clearToasts, getToasts } from '@/components/toastStore';
import { AutomationModule } from '@/modules/integrations/automation';
import { ConnectionPanel } from '@/modules/integrations/_automation/ConnectionPanel';
import { readRequirements, writeManifest } from '@/modules/integrations/_automation/manifest';
import * as marketplace from '@/lib/data-source/automation-marketplace';
import en from '@/lib/seed-raw/i18n/areas/en/automation-marketplace';
import ar from '@/lib/seed-raw/i18n/areas/ar/automation-marketplace';
import { findUntranslated } from '@/test/helpers/untranslated';
import { renderWithProviders } from '@/test/render';

const EN = en.automationMarketplace;
const AR = ar.automationMarketplace;
const DATA = [
  'Late delivery alert',
  'Returns sync',
  'Pickup reminder',
  'Example store',
  'Example mail',
  'First public version.',
];

vi.mock('@tanstack/react-router', async (original) => ({
  ...(await original<typeof import('@tanstack/react-router')>()),
  Link: ({ children }: { children: React.ReactNode }) => <a href="/integrations/catalog">{children}</a>,
}));

const show = (
  search: string,
  options: Parameters<typeof renderWithProviders>[1] = { capabilities: ['all'] },
) => {
  window.history.replaceState(null, '', `/integrations/automation${search}`);
  return renderWithProviders(<AutomationModule />, options);
};
const messages = () => getToasts().map((toast) => toast.message);
const press = async (name: string) => userEvent.click(await screen.findByRole('button', { name }));

beforeEach(() => {
  clearToasts();
  vi.restoreAllMocks();
});

describe('AutomationModule', () => {
  it('lists listings, opens one, and installs it switched on', async () => {
    const install = vi.spyOn(marketplace, 'installListing');
    show('?view=browse&focus=aal_late_alert');
    const panel = await screen.findByRole('dialog', { name: 'Late delivery alert' });
    await userEvent.click(await within(panel).findByRole('button', { name: EN.install.open }));
    const submit = within(panel).getByRole('button', { name: EN.install.submitDraft });
    expect(submit).toBeDisabled();
    await userEvent.type(within(panel).getByLabelText('delay_minutes'), '20');
    await userEvent.type(within(panel).getByLabelText('reply_address'), 'ops');
    await userEvent.selectOptions(
      await within(panel).findByLabelText('Connection: store'),
      await within(panel).findByRole('option', { name: 'Example store' }),
    );
    await userEvent.click(within(panel).getByLabelText(EN.install.activate));
    await userEvent.click(within(panel).getByRole('button', { name: EN.install.submitActive }));
    await waitFor(() => expect(messages()).toContain(EN.install.doneActive));
    expect(install.mock.calls[0]![0]).toEqual({
      versionId: 'aalv_late_alert_2',
      scopeType: 'tenant',
      scopeId: 'org_rashed',
      values: { delay_minutes: '20', reply_address: 'ops' },
      connections: { store: 'icn_store' },
      activate: true,
    });
    await waitFor(() => expect(window.location.search).toContain('view=installed'));
  });

  it('shows the update before applying it', async () => {
    show('?view=installed&focus=aai_late_alert');
    await press(EN.installed.check);
    expect(await screen.findByText(/Updates from Version 1 to Version 2\./)).toBeInTheDocument();
    await press(EN.installed.apply);
    await waitFor(() => expect(messages()).toContain(EN.installed.applied));
  });

  it('keeps the refused draft and explains the refusal', async () => {
    vi.spyOn(marketplace, 'releaseListingVersion').mockRejectedValue(
      new marketplace.MarketplaceError('visibility'),
    );
    const save = vi.spyOn(marketplace, 'saveListingVersion');
    show('?view=browse&action=new');
    const panel = await screen.findByRole('dialog', { name: EN.publish.open });
    const source = within(panel).getByLabelText(EN.kind.workflow_template);
    await userEvent.selectOptions(
      source,
      await within(source).findByRole('option', { name: 'Exampleparcel KSA inbound intake' }),
    );
    await userEvent.type(within(panel).getByLabelText(EN.publish.title), 'Intake copy');
    await userEvent.type(within(panel).getByLabelText(EN.publish.values), 'delay, city');
    await userEvent.click(within(panel).getByRole('button', { name: EN.publish.submit }));
    expect(await within(panel).findByText(EN.publish.draftKept)).toBeInTheDocument();
    expect(within(panel).getByText(EN.errors.visibility)).toBeInTheDocument();
    expect(save.mock.calls[0]![0]).toMatchObject({
      sourceId: 'tpl_intake_exampleparcel',
      title: 'Intake copy',
      visibility: 'private',
      manifest: { variable_schema: { keys: ['delay', 'city'] } },
    });
    await userEvent.click(within(panel).getByRole('button', { name: EN.publish.submit }));
    await waitFor(() => expect(marketplace.releaseListingVersion).toHaveBeenCalledTimes(2));
    expect(save).toHaveBeenCalledTimes(1);
  });

  it('adds a connection and does not show the secret again', async () => {
    const value = crypto.randomUUID();
    show('?view=connections&action=new');
    const panel = await screen.findByRole('dialog', { name: EN.connection.new });
    await userEvent.type(within(panel).getByLabelText(EN.columns.name), 'Demo store');
    await userEvent.type(within(panel).getByLabelText(EN.connection.service), 'demo_store');
    const secret = within(panel).getByLabelText(EN.secret.api_key);
    expect(secret).toHaveAttribute('type', 'password');
    await userEvent.type(secret, value);
    await userEvent.click(within(panel).getByRole('button', { name: EN.connection.create }));
    await waitFor(() => expect(messages()).toContain(EN.connection.created));
    expect(await screen.findByRole('dialog', { name: 'Demo store' })).toBeInTheDocument();
    expect(document.body.innerHTML).not.toContain(value);
    expect(messages().join()).not.toContain(value);
  });

  it('starts a provider sign-in only when it is set up', async () => {
    const connection = {
      id: 'icn_mail',
      owner_scope_type: 'tenant' as const,
      owner_scope_id: 'org_rashed',
      provider_key: 'example_mail',
      name: 'Example mail',
      auth_type: 'oauth2_authorization_code_pkce' as const,
      status: 'draft',
    };
    const leave = vi.fn();
    const { unmount } = renderWithProviders(<ConnectionPanel connection={connection} onLeave={leave} />, {
      capabilities: ['all'],
    });
    expect(await screen.findByText(EN.errors.signInNotSetUp)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: EN.connection.signIn })).toBeDisabled();
    unmount();
    const client = await import('@/lib/data-source/automation-marketplace');
    vi.spyOn(client, 'isSignInSetUp').mockResolvedValue(true);
    vi.spyOn(client, 'startSignIn').mockResolvedValue('https://identity.example.test/authorize');
    renderWithProviders(<ConnectionPanel connection={connection} onLeave={leave} />, {
      capabilities: ['all'],
    });
    await waitFor(() => expect(screen.getByRole('button', { name: EN.connection.signIn })).toBeEnabled());
    await press(EN.connection.signIn);
    await waitFor(() => expect(leave).toHaveBeenCalledWith('https://identity.example.test/authorize'));
  });

  it('lets only platform staff decide a review', async () => {
    const tenantUser = {
      capabilities: ['automation_marketplace.read', 'automation_marketplace.review'],
      user: { access_scope_type: 'tenant' as const, access_scope_id: null, organization_id: 'org_rashed' },
    };
    const { unmount } = show('?view=reviews&focus=aar_returns_sync', { identity: tenantUser });
    expect(await screen.findByText(EN.review.platformOnly)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: new RegExp(`^${EN.review.approve}`) })).toBeDisabled();
    unmount();
    const decide = vi.spyOn(marketplace, 'decideReview').mockResolvedValue();
    show('?view=reviews&focus=aar_returns_sync', {
      identity: {
        capabilities: ['all'],
        user: { access_scope_type: 'platform', access_scope_id: null, organization_id: 'org_rashed' },
      },
    });
    await userEvent.type(await screen.findByLabelText(EN.review.notes), 'Clear and safe');
    await press(EN.review.approve);
    await waitFor(() =>
      expect(decide.mock.calls[0]![0]).toEqual({
        reviewId: 'aar_returns_sync',
        decision: 'approved',
        notes: 'Clear and safe',
      }),
    );
  });

  it('asks for each action the permission the server checks', async () => {
    const { unmount } = show('', { capabilities: [] });
    expect(screen.queryByRole('tablist')).toBeNull();
    unmount();
    const reader = show('?view=connections', { capabilities: ['automation_marketplace.read'] });
    expect(screen.getByRole('button', { name: new RegExp(`^${EN.connection.new}`) })).toBeDisabled();
    expect(screen.queryByText('Example store')).toBeNull();
    reader.unmount();
    show('?view=browse&focus=aal_late_alert', { capabilities: ['automation_marketplace.read'] });
    expect(await screen.findByRole('button', { name: new RegExp(`^${EN.install.open}`) })).toBeDisabled();
    expect(screen.getByRole('button', { name: new RegExp(`^${EN.listing.newVersion}`) })).toBeDisabled();
  });

  it('says so when the record in the address is not there', async () => {
    show('?view=browse&focus=gone');
    expect(await screen.findByText(EN.missing.hint)).toBeInTheDocument();
  });

  it.each([
    ['?view=browse', AR.publish.open],
    ['?view=browse&focus=aal_late_alert', AR.install.open],
    ['?view=browse&action=new', AR.publish.saveDraft],
    ['?view=browse&version=aalv_late_alert_2', AR.install.submitDraft],
    ['?view=installed&focus=aai_late_alert', AR.installed.fork],
    ['?view=connections&focus=icn_store', AR.connection.revoke],
    ['?view=connections&action=new', AR.connection.create],
    ['?view=reviews&focus=aar_returns_sync', AR.review.reject],
  ])('renders %s in Arabic', async (search, name) => {
    show(search, { locale: 'ar', capabilities: ['all'] });
    await screen.findByRole('button', { name, hidden: true });
    await waitFor(() => expect(document.querySelector('.state--loading')).toBeNull());
    const allowed = [
      ...DATA,
      'Tells the client when a shipment passes its promised time.',
      'Choose how many minutes late a shipment may be before the client is told.',
      'delay_minutes',
      'reply_address',
      'store',
      'Swift Express KSA',
      'Demo store',
    ];
    const labels = [...document.querySelectorAll('option')]
      .map((option) => option.textContent ?? '')
      .filter((label) => /^[\x20-\x7e·]+$/.test(label));
    const scope = [...document.querySelectorAll('.drawer')];
    for (const root of scope.length
      ? scope
      : [document.querySelector('.tabs')!, document.querySelector('.page-header')!]) {
      expect(findUntranslated(root, [...allowed, ...labels, 'Rashed', 'Holding', 'Logistics'])).toEqual([]);
    }
  });
});

describe('listing contract', () => {
  it('reads every shape the server accepts', () => {
    expect(
      readRequirements({
        variable_schema: { limit: { type: 'number' }, on: { type: 'boolean' } },
        connection_requirements: { mail: { auth_types: ['api_key'] } },
        install_constraints: { allowed_target_scope_types: ['client'] },
      }),
    ).toEqual({
      values: [
        { key: 'limit', type: 'number' },
        { key: 'on', type: 'yes_no' },
      ],
      connections: [{ key: 'mail', authTypes: ['api_key'] }],
      scopeTypes: ['client'],
    });
  });

  it('keeps the rules of the earlier version that the form does not show', () => {
    const manifest = writeManifest(
      {
        egress_profile: { https_only: true },
        variable_schema: { limit: { type: 'number' } },
        capability_requirements: ['workflow_runs.write'],
      },
      {
        title: 'A',
        summary: 'B',
        values: ['limit', 'city'],
        connections: [{ key: 'mail', authTypes: [] }],
        scopeTypes: ['tenant'],
      },
    );
    expect(manifest).toMatchObject({
      display: { title: 'A', summary: 'B' },
      egress_profile: { https_only: true },
      capability_requirements: ['workflow_runs.write'],
      variable_schema: {
        keys: ['limit', 'city'],
        properties: { limit: { type: 'number' }, city: { type: 'string' } },
      },
      connection_requirements: { bindings: [{ key: 'mail' }] },
      install_constraints: { allowed_target_scope_types: ['tenant'] },
    });
  });
});
