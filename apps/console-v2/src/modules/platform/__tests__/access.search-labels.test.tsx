// #2315: on Platform → Access, the roles, assignments and templates tables show a seeded role template by its catalog
// label in the active language (#2298). The table search box and a column's "contains" filter must match that shown
// label, and still match the stored name and key. Labels only: nothing the screen sends to the server carries them.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { resolveUiMessages } from '@masarx/config';
import { renderWithProviders } from '@/test/render';
import { AccessModule } from '@/modules/platform/access';
import * as api from '@/lib/api';
import * as queries from '@/lib/queries';
import type { AccessPolicyResolution } from '@/lib/queries';
import arShell from '@/lib/seed-raw/i18n/areas/ar/shell';
import enShell from '@/lib/seed-raw/i18n/areas/en/shell';
import { ownViewKey } from '@/test/helpers/saved-view';

const SHELL_COPY = { en: enShell, ar: arShell };
const VIEW_KEYS = ['rbac_roles', 'rbac_user_role_assignments', 'rbac_role_templates'];
// Stored names in the demo rows (apps/console-v2/src/lib/seed-raw/rbac.js).
const CUSTOM_ROLE = 'Incident Response (on-call)';

function templateLabel(locale: 'en' | 'ar', key: string): string {
  const ui = resolveUiMessages(locale).ui as {
    resourceDetail: { values: { role_template: Record<string, string> } };
  };
  return ui.resourceDetail.values.role_template[key]!;
}

function mockResolver() {
  vi.spyOn(queries, 'useResolveAccessPolicy').mockReturnValue({
    data: {
      policy: { capabilities: [], roles: [], assignments: { user_type: {} }, resource_map: {}, denies: [] },
      settings_id: 'set_test_demo',
      settings_version_id: 'sv_test_demo',
      scope_type: 'tenant',
      scope_id: 'org_rashed',
      scope_path: [{ scope_type: 'tenant', scope_id: 'org_rashed' }],
      settings_resolution_id: 'srlv_test_2315',
    } as AccessPolicyResolution,
    isLoading: false,
    isSuccess: true,
    isError: false,
  } as unknown as ReturnType<typeof queries.useResolveAccessPolicy>);
}

function renderAccess(locale: 'en' | 'ar') {
  mockResolver();
  return renderWithProviders(<AccessModule />, {
    locale,
    identity: {
      capabilities: ['access_policy.read', 'access_policy.approve'],
      user: { access_scope_type: 'platform', organization_id: 'org_platform' },
      scope: { tenant: { id: 'org_rashed', label: 'Rashed Logistics', rank: 2 } },
    },
  });
}

async function openPane(tab: 'roles' | 'assignments' | 'templates'): Promise<HTMLElement> {
  fireEvent.click(await screen.findByTestId(`access-tab-${tab}`));
  const pane = await screen.findByTestId(`access-${tab}-pane`);
  // Rows have loaded once a key cell shows.
  await within(pane).findAllByText(tab === 'templates' ? /^warehouse_operator$/ : /^finance$/);
  return pane;
}

function search(pane: HTMLElement, locale: 'en' | 'ar', text: string) {
  const input = within(pane).getByPlaceholderText(SHELL_COPY[locale].shell.table.search);
  fireEvent.change(input, { target: { value: text } });
}

// The key cell (mono, exact text) identifies a row in each table.
function keyCells(pane: HTMLElement, key: string): HTMLElement[] {
  return within(pane).queryAllByText(new RegExp(`^${key}$`));
}

describe.each(['en', 'ar'] as const)('Access table search on role labels in %s (#2315)', (locale) => {
  beforeEach(() => {
    vi.restoreAllMocks();
    for (const key of VIEW_KEYS) localStorage.removeItem(ownViewKey(key));
    window.history.pushState(null, '', '/platform/access');
  });

  it('finds a seeded role by the label shown in this language, and not other roles', async () => {
    renderAccess(locale);
    const pane = await openPane('roles');
    search(pane, locale, templateLabel(locale, 'ops_admin'));

    await waitFor(() => expect(keyCells(pane, 'driver')).toEqual([]));
    expect(keyCells(pane, 'ops_admin').length).toBeGreaterThan(0);
    expect(keyCells(pane, 'finance')).toEqual([]);
    expect(keyCells(pane, 'incident_response_oncall')).toEqual([]);
  });

  it('matches the shown label regardless of letter case, as the search did before', async () => {
    renderAccess(locale);
    const pane = await openPane('roles');
    search(pane, locale, templateLabel(locale, 'fleet_manager').toUpperCase());

    await waitFor(() => expect(keyCells(pane, 'driver')).toEqual([]));
    expect(keyCells(pane, 'fleet_manager').length).toBeGreaterThan(0);
  });

  it('still finds a seeded role by its stored name and by its key', async () => {
    renderAccess(locale);
    const pane = await openPane('roles');

    search(pane, locale, 'Ops Admin');
    await waitFor(() => expect(keyCells(pane, 'driver')).toEqual([]));
    expect(keyCells(pane, 'ops_admin').length).toBeGreaterThan(0);

    search(pane, locale, 'fleet_manager');
    await waitFor(() => expect(keyCells(pane, 'ops_admin')).toEqual([]));
    expect(keyCells(pane, 'fleet_manager').length).toBeGreaterThan(0);
  });

  it('finds a custom role by its stored name', async () => {
    renderAccess(locale);
    const pane = await openPane('roles');
    search(pane, locale, CUSTOM_ROLE);

    await waitFor(() => expect(keyCells(pane, 'ops_admin')).toEqual([]));
    expect(keyCells(pane, 'incident_response_oncall').length).toBeGreaterThan(0);
  });

  it('applies a saved "contains" filter on the Name column to the shown label', async () => {
    localStorage.setItem(
      ownViewKey('rbac_roles'),
      JSON.stringify({
        activeViewId: 'default',
        views: {
          default: {
            name: 'Default',
            filters: { name: { op: 'contains', value: templateLabel(locale, 'driver') } },
          },
        },
      }),
    );
    renderAccess(locale);
    fireEvent.click(await screen.findByTestId('access-tab-roles'));
    const pane = await screen.findByTestId('access-roles-pane');
    await waitFor(() => expect(keyCells(pane, 'driver').length).toBeGreaterThan(0));
    expect(keyCells(pane, 'ops_admin')).toEqual([]);
    expect(keyCells(pane, 'finance')).toEqual([]);
  });

  it('finds assignments by the shown role label', async () => {
    renderAccess(locale);
    const pane = await openPane('assignments');
    search(pane, locale, templateLabel(locale, 'agreements_admin'));

    await waitFor(() => expect(keyCells(pane, 'finance')).toEqual([]));
    expect(keyCells(pane, 'agreements_admin').length).toBeGreaterThan(0);
    expect(keyCells(pane, 'ops_admin')).toEqual([]);
  });

  it('finds a seeded template by the shown label, and still by its stored name', async () => {
    renderAccess(locale);
    const pane = await openPane('templates');

    search(pane, locale, templateLabel(locale, 'warehouse_operator'));
    await waitFor(() => expect(keyCells(pane, 'driver')).toEqual([]));
    expect(keyCells(pane, 'warehouse_operator').length).toBeGreaterThan(0);

    // Clear the first search so the stored-name search starts from every row.
    search(pane, locale, '');
    await waitFor(() => expect(keyCells(pane, 'driver').length).toBeGreaterThan(0));

    search(pane, locale, 'Warehouse Operator');
    await waitFor(() => expect(keyCells(pane, 'driver')).toEqual([]));
    expect(keyCells(pane, 'warehouse_operator').length).toBeGreaterThan(0);
  });

  it('sends no label to the server: list reads keep their stored filters', async () => {
    const list = vi.spyOn(api, 'ui_list_resource_complete');
    renderAccess(locale);
    const pane = await openPane('roles');
    const label = templateLabel(locale, 'finance');
    search(pane, locale, label);
    await waitFor(() => expect(keyCells(pane, 'driver')).toEqual([]));

    expect(list).toHaveBeenCalled();
    expect(JSON.stringify(list.mock.calls)).not.toContain(label);
  });
});
