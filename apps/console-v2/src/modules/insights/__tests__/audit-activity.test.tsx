// The audit trail tab: readable entries, server-side filters and search, the entry panel, export and the check.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import userEvent from '@testing-library/user-event';
import type { AuditEvent } from '@/lib/api';
import * as insights from '@/lib/data-source/insights';
import { findUntranslated } from '@/test/helpers/untranslated';
import { renderWithProviders } from '@/test/render';
import { auditCsv, auditFieldChanges } from '../_audit-words';
import { AuditModule } from '../audit';

const event = (more: Partial<AuditEvent>): AuditEvent => ({
  id: 'aev_1',
  organization_id: 'org_1',
  created_at: '2026-12-25T07:00:00Z',
  category: 'customers',
  action: 'customers.client_updated',
  outcome: 'success',
  actor_type: 'user',
  actor_user_id: 'usr_1',
  actor_name: 'Example Person',
  on_behalf_of_user_id: null,
  on_behalf_of_name: null,
  support_session_id: null,
  authorization_mode: 'direct',
  allow_changes: false,
  source_app: 'portal',
  resource_type: 'client',
  resource_id: 'cli_1',
  resource_label: 'Example Parcel',
  reason: null,
  changes: null,
  metadata: {},
  correlation_id: null,
  seq: 7,
  hash: 'ab12',
  ...more,
});

describe('audit entries', () => {
  it('marks a value as hidden when only the fact of the change was kept', () => {
    expect(
      auditFieldChanges(
        event({ changes: { name: { from: 'A', to: 'B' }, email: { hidden: true }, token: '[REDACTED]' } }),
      ).map(({ field, hidden }) => [field, hidden]),
    ).toEqual([
      ['name', false],
      ['email', true],
      ['token', true],
    ]);
  });

  it('exports the actor and represented user separately from the affected record', () => {
    const csv = auditCsv([
      event({
        actor_type: 'platform',
        actor_user_id: 'agent',
        actor_name: 'Agent',
        resource_id: 'affected',
        on_behalf_of_user_id: 'member',
        on_behalf_of_name: '=Member',
        authorization_mode: 'support_session',
        support_session_id: 'visit',
      }),
    ]);
    const [header, row] = csv.split('\r\n');
    expect(header).toMatch(
      /on_behalf_of_user_id,on_behalf_of_name,support_session_id,authorization_mode,allow_changes$/,
    );
    expect(row).toContain('"agent","Agent"');
    expect(row).toContain('"affected"');
    expect(row).toMatch(/"member","'=Member","visit","support_session","false"$/);
  });

  it('exports text a spreadsheet will not run, with the entry number and seal', () => {
    const csv = auditCsv([event({ resource_label: '=HYPERLINK("x")', reason: 'one, two' })]);
    expect(csv).toContain(`"'=HYPERLINK(""x"")"`);
    expect(csv).toContain('"one, two"');
    expect(csv.split('\r\n')[1]).toMatch(/"7","ab12","","","","direct","false"$/);
  });
});

describe('AuditActivity', () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => vi.restoreAllMocks());
  const open = (locale: 'en' | 'ar' = 'en', address = '/', capabilities = ['all']) => {
    const router = createRouter({
      routeTree: createRootRoute({ component: AuditModule }),
      history: createMemoryHistory({ initialEntries: [address] }),
    });
    renderWithProviders(<RouterProvider router={router as never} />, { locale, capabilities });
    return router;
  };
  /** A cell's text; the filter lists hold the same words. */
  const cell = (text: string) => screen.queryByText(text, { selector: 'bdi' });

  it('says who did what to which record, and whether it was allowed', async () => {
    open();
    const row = (await screen.findByText('Role changed')).closest('tr')!;
    expect(within(row).getByText('Rashed Al-Otaibi')).toBeInTheDocument();
    expect(within(row).getByText('Dispatcher')).toBeInTheDocument();
    expect(within(row).getByText('Refused')).toBeInTheDocument();
    // MasarX staff appear to an organization without a name.
    expect(screen.getByText('MasarX support')).toBeInTheDocument();
  });

  it('keeps the support agent and represented tenant identity visible', async () => {
    const user = userEvent.setup();
    open();
    await user.click(await screen.findByText('Support visit'));
    const entry = await screen.findByTestId('audit-entry');
    expect(within(entry).getByText('Maha Al-Qahtani')).toBeInTheDocument();
    expect(within(entry).getByText('Rashed Al-Otaibi')).toBeInTheDocument();
    expect(within(entry).getByText('Support session', { selector: 'bdi' })).toBeInTheDocument();
    expect(within(entry).getByText('Changes allowed')).toBeInTheDocument();
  });

  it('keeps both server-provided identities when display names are unavailable', async () => {
    vi.spyOn(insights, 'listAuditEvents').mockResolvedValue({
      rows: [
        event({
          actor_type: 'platform',
          actor_user_id: 'agent-id',
          actor_name: null,
          authorization_mode: 'support_session',
          support_session_id: 'visit-id',
          on_behalf_of_user_id: 'member-id',
        }),
      ],
      next_cursor: null,
    });
    const user = userEvent.setup();
    open('en', '/', ['audit_log.read']);
    await user.click(await screen.findByText('Example Parcel'));
    const entry = within(await screen.findByTestId('audit-entry'));
    expect(entry.getByText('Who').parentElement).toHaveTextContent('agent-id');
    expect(entry.getByText('On behalf of').parentElement).toHaveTextContent('member-id');
    expect(entry.getByText('Authorizing support session').parentElement).toHaveTextContent('visit-id');
  });

  it('shows the agent and represented user for a read-only visit in Arabic', async () => {
    const user = userEvent.setup();
    open('ar', '/', ['audit_log.read']);
    expect(await screen.findByText('عرض سجل وصول الدعم')).toBeInTheDocument();
    await user.click(screen.getByText('عرض دورة حياة المستأجر'));
    const entry = await screen.findByTestId('audit-entry');
    expect(document.documentElement.dir).toBe('rtl');
    for (const label of [
      'Maha Al-Qahtani',
      'Rashed Al-Otaibi',
      'جلسة دعم',
      'للقراءة فقط',
      'ses_support_2',
      'دورة حياة المستأجر',
    ]) {
      expect(within(entry).getByText(label, { selector: 'bdi' })).toBeInTheDocument();
    }
    expect(findUntranslated(entry)).toEqual([]);
  });

  it.each([
    ['Support access ended', 'Lina Omar', 'Direct access', 'ses_support_1'],
    ['Support access expired', 'Automatic', 'Automatic', 'ses_support_2'],
  ])('separates the actor from the affected visit for %s', async (action, who, authority, visit) => {
    const user = userEvent.setup();
    open('en', '/', ['audit_log.read']);
    await user.click(await screen.findByText(action));
    const entry = within(await screen.findByTestId('audit-entry'));
    expect(entry.getByText('Who').parentElement).toHaveTextContent(who);
    expect(entry.getByText('Authorization').parentElement).toHaveTextContent(authority);
    expect(entry.getByText('Affected support session').parentElement).toHaveTextContent(visit);
    expect(entry.queryByText('On behalf of')).toBeNull();
    expect(entry.queryByText('Authorizing support session')).toBeNull();
    expect(entry.queryByText('Change access')).toBeNull();
    expect(entry.queryByText('Maha Al-Qahtani')).toBeNull();
  });

  it('filters support activity by authorization and represented user on the server', async () => {
    const list = vi.spyOn(insights, 'listAuditEvents');
    const user = userEvent.setup();
    const router = open();
    await screen.findByText('Support access ended');
    await user.click(screen.getByRole('button', { name: 'Filters' }));
    await screen.findByRole('option', { name: 'Support session' });
    await user.selectOptions(screen.getByRole('combobox', { name: 'Authorization' }), 'support_session');
    await waitFor(() =>
      expect(list.mock.lastCall?.[0]).toMatchObject({ authorization_mode: 'support_session' }),
    );
    await waitFor(() => expect(cell('Support access ended')).toBeNull());
    // Updating the address must not request a second page with a different time boundary.
    expect(
      list.mock.calls.filter(([filters]) => filters.authorization_mode === 'support_session'),
    ).toHaveLength(1);
    expect(cell('Tenant lifecycle viewed')).toBeInTheDocument();
    expect(cell('Support access history viewed')).toBeNull();
    await user.selectOptions(screen.getByRole('combobox', { name: 'On behalf of' }), 'usr_admin_rashed');
    await waitFor(() =>
      expect(list.mock.lastCall?.[0]).toMatchObject({
        authorization_mode: 'support_session',
        on_behalf_of_user_id: 'usr_admin_rashed',
      }),
    );
    expect(router.state.location.search).toEqual({
      authorization: 'support_session',
      represented: 'usr_admin_rashed',
    });
    await user.click(screen.getByRole('button', { name: 'Remove filter: Authorization: Support session' }));
    await waitFor(() =>
      expect(list.mock.lastCall?.[0]).toEqual({
        from: expect.any(String),
        on_behalf_of_user_id: 'usr_admin_rashed',
      }),
    );
    expect(cell('Support access started')).toBeInTheDocument();
    expect(cell('Role changed')).toBeNull();
  });

  it('opens a represented-user link without matching direct actions by the same person', async () => {
    open('en', '/?represented=usr_admin_rashed', ['audit_log.read']);
    await screen.findByText('Tenant lifecycle viewed');
    expect(cell('Support access started')).toBeInTheDocument();
    expect(cell('Support access history viewed')).toBeNull();
    expect(cell('Support access ended')).toBeNull();
  });

  it('filters and searches on the server', async () => {
    const list = vi.spyOn(insights, 'listAuditEvents');
    const user = userEvent.setup();
    const router = open();
    await waitFor(() => expect(cell('Role changed')).toBeInTheDocument());
    await user.click(screen.getByRole('button', { name: 'Filters' }));
    await user.selectOptions(screen.getByRole('combobox', { name: 'Area' }), 'billing');
    await waitFor(() => expect(cell('Role changed')).toBeNull());
    expect(cell('Invoice changed')).toBeInTheDocument();
    // The filter is in the address, so the page can be shared.
    expect(router.state.location.search).toEqual({ category: 'billing' });
    await user.click(screen.getByRole('button', { name: 'Remove filter: Area: Billing' }));
    await user.type(screen.getByPlaceholderText(/Search/), 'Example Parcel');
    await waitFor(() =>
      expect(list.mock.lastCall?.[0]).toEqual({ from: expect.any(String), q: 'Example Parcel' }),
    );
    await waitFor(() => expect(cell('Invoice changed')).toBeNull());
    expect(cell('Client changed')).toBeInTheDocument();
  });

  it('opens a shared link on the same filters', async () => {
    const list = vi.spyOn(insights, 'listAuditEvents');
    open('en', '/?range=90d&outcome=denied');
    await waitFor(() => expect(cell('Role changed')).toBeInTheDocument());
    expect(cell('Invoice changed')).toBeNull();
    expect(screen.getByRole('combobox', { name: 'Time' })).toHaveValue('90d');
    expect(list.mock.lastCall?.[0]).toMatchObject({ outcome: 'denied' });
  });

  it('opens an entry with before and after, and never shows a private value', async () => {
    const user = userEvent.setup();
    open();
    await user.click(await screen.findByText('Webhook changed'));
    const entry = await screen.findByTestId('audit-entry');
    expect(within(entry).getByText('Requests per hour').closest('tr')).toHaveTextContent('6001,200');
    expect(within(entry).getByText('Access key').closest('tr')).toHaveTextContent('The value is private');
    expect(within(entry).getByText('1,008')).toBeInTheDocument();
  });

  it('exports what the filters select and reports the check', async () => {
    const save = vi.spyOn(insights, 'exportAuditEvents');
    URL.createObjectURL = vi.fn(() => 'blob:audit');
    URL.revokeObjectURL = vi.fn();
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    const user = userEvent.setup();
    open();
    await screen.findByText('Role changed');
    await user.click(screen.getByRole('button', { name: 'Export' }));
    await waitFor(() => expect(URL.createObjectURL).toHaveBeenCalled());
    expect(save.mock.lastCall?.[0]).toEqual({ from: expect.any(String) });
    vi.spyOn(insights, 'verifyAuditTrail').mockResolvedValue({
      intact: false,
      checked: 40,
      pending: 0,
      first_problem_seq: 12,
      last_seq: 40,
      last_hash: null,
    });
    await user.click(await screen.findByRole('button', { name: 'Check integrity' }));
    expect(await screen.findByText(/altered at entry 12/)).toBeInTheDocument();
  });

  it('loads the next page', async () => {
    vi.spyOn(insights, 'listAuditEvents').mockImplementation(async (_filters, cursor) =>
      cursor
        ? { rows: [event({ id: 'aev_0', resource_label: 'Older client' })], next_cursor: null }
        : { rows: [event({})], next_cursor: { created_at: '2026-12-25T07:00:00Z', id: 'aev_1' } },
    );
    const user = userEvent.setup();
    open();
    await user.click(await screen.findByRole('button', { name: 'Load more' }));
    expect(await screen.findByText('Older client')).toBeInTheDocument();
    expect(screen.getByText('Example Parcel')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull();
  });

  it('reads in Arabic', async () => {
    const user = userEvent.setup();
    open('ar');
    await user.click(await screen.findByText('تغيير الويب هوك'));
    expect(findUntranslated(await screen.findByTestId('audit-entry'))).toEqual([]);
    expect(findUntranslated(screen.getByTestId('audit-filter-bar'))).toEqual([]);
  });

  it('reads nothing without the audit permission', async () => {
    const list = vi.spyOn(insights, 'listAuditEvents');
    renderWithProviders(<AuditModule />, { capabilities: ['observability.read', 'users.read'] });
    expect(await screen.findByText(/do not have permission to view the audit log/)).toBeInTheDocument();
    expect(list).not.toHaveBeenCalled();
  });
});
