// #2298: Platform → Access names each seeded role template by the shared catalog label
// (`ui.resourceDetail.values.role_template`) in English and Arabic, and shows a tenant's own or renamed role name as
// stored, isolated in <bdi> (or U+2068..U+2069 in plain text). Labels only: the grant select still sends the role id.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { resolveUiMessages } from '@masarx/config';
import { renderWithProviders } from '@/test/render';
import { AccessModule } from '@/modules/platform/access';
import * as api from '@/lib/api';
import * as queries from '@/lib/queries';
import * as toastStore from '@/components/toastStore';
import type { AccessPolicyResolution } from '@/lib/queries';
import arAccess from '@/lib/seed-raw/i18n/areas/ar/platform-access';
import enAccess from '@/lib/seed-raw/i18n/areas/en/platform-access';

const ACCESS_COPY = { en: enAccess, ar: arAccess };

const FSI = '\u2068';
const PDI = '\u2069';
const CUSTOM_ROLE = 'Incident Response (on-call)';
const RENAMED_ROLE = 'Ops Admin (renamed)';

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
      settings_resolution_id: 'srlv_test_2298',
    } as AccessPolicyResolution,
    isLoading: false,
    isSuccess: true,
    isError: false,
  } as unknown as ReturnType<typeof queries.useResolveAccessPolicy>);
}

// The seeded `finance` role renamed by the tenant: its key is still a template key, its name is the tenant's own.
function renameFinanceRole() {
  const actualList = api.ui_list_resource_complete;
  vi.spyOn(api, 'ui_list_resource_complete').mockImplementation(async (key, opts) => {
    const result = await actualList(key, opts);
    if (key !== 'rbac_roles') return result;
    return {
      ...result,
      rows: ((result.rows ?? []) as Array<Record<string, unknown>>).map((row) =>
        row.key === 'finance' ? { ...row, name: RENAMED_ROLE } : row,
      ),
    };
  });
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

describe.each(['en', 'ar'] as const)('Access role and template names in %s (#2298)', (locale) => {
  beforeEach(() => {
    vi.restoreAllMocks();
    window.history.pushState(null, '', '/platform/access');
  });

  it('reads the catalog in each language: Arabic labels are Arabic, English labels are the seeded names', () => {
    expect(templateLabel('en', 'ops_admin')).toBe('Ops Admin');
    expect(templateLabel('ar', 'ops_admin')).toMatch(/[\u0600-\u06FF]/);
  });

  it('names seeded roles by their catalog label and a custom or renamed role as stored, in <bdi>', async () => {
    renameFinanceRole();
    renderAccess(locale);
    fireEvent.click(await screen.findByTestId('access-tab-roles'));
    const pane = await screen.findByTestId('access-roles-pane');

    const seeded = await within(pane).findAllByText(templateLabel(locale, 'ops_admin'));
    expect(seeded.map((node) => node.tagName)).not.toContain('BDI');
    if (locale === 'ar') expect(within(pane).queryAllByText('Ops Admin')).toEqual([]);

    const custom = within(pane).getAllByText(CUSTOM_ROLE);
    expect(custom.map((node) => node.tagName)).toEqual(custom.map(() => 'BDI'));
    const renamed = within(pane).getAllByText(RENAMED_ROLE);
    expect(renamed.map((node) => node.tagName)).toEqual(renamed.map(() => 'BDI'));
    expect(within(pane).queryAllByText(templateLabel(locale, 'finance'))).toEqual([]);
  });

  it('names seeded templates by their catalog label in the templates table and drawer title', async () => {
    renderAccess(locale);
    fireEvent.click(await screen.findByTestId('access-tab-templates'));
    const pane = await screen.findByTestId('access-templates-pane');
    const label = templateLabel(locale, 'warehouse_operator');
    expect((await within(pane).findAllByText(label)).length).toBeGreaterThan(0);
    if (locale === 'ar') expect(within(pane).queryAllByText(/Warehouse Operator/)).toEqual([]);

    fireEvent.click(within(pane).getAllByText(/^warehouse_operator$/)[0]!);
    await screen.findByTestId('rbac-template-drawer-body');
    const title =
      locale === 'ar'
        ? `${FSI}${label}${PDI} - ${FSI}warehouse_operator${PDI}`
        : `${label} - warehouse_operator`;
    expect(document.body.textContent).toContain(title);
  });

  it('names the assigned role by its catalog label in the assignments table', async () => {
    renderAccess(locale);
    fireEvent.click(await screen.findByTestId('access-tab-assignments'));
    const pane = await screen.findByTestId('access-assignments-pane');
    const labels = await within(pane).findAllByText(templateLabel(locale, 'finance'));
    expect(labels.length).toBeGreaterThan(0);
    if (locale === 'ar') expect(within(pane).queryAllByText('Finance')).toEqual([]);
  });

  it('names the role by its catalog label in the revoke title, the "Role revoked" toast and the evidence panel', async () => {
    const ds = await import('@/lib/data-source');
    const revoke = vi.spyOn(ds, 'rbac_revoke_role_v1').mockResolvedValue({
      ok: true,
      rbac_user_role_assignment_id: 'ura_test_2298',
      correlation_id: 'cor_test_2298',
    } as never);
    const toast = vi.spyOn(toastStore, 'pushToast');
    const revokeLabel = ACCESS_COPY[locale].platformAccess.accessModule.revoke;
    const { queryClient } = renderAccess(locale);
    fireEvent.click(await screen.findByTestId('access-tab-roles'));
    await waitFor(() => {
      const assignments = queryClient.getQueryData<{ rows?: Array<{ role_key?: string }> }>(
        queries.qk.completeList('rbac_user_role_assignments', { filter: { organization_id: 'org_rashed' } }),
      );
      expect(assignments?.rows?.some((row) => row.role_key === 'finance')).toBe(true);
    });
    const pane = await screen.findByTestId('access-roles-pane');
    fireEvent.click((await within(pane).findAllByText(/^finance$/))[0]!);
    const assignees = await screen.findByTestId('rbac-role-drawer-assignees');
    fireEvent.click(within(assignees).getAllByRole('button', { name: revokeLabel })[0]!);
    await screen.findByTestId('rbac-revoke-modal-body');
    const copy = ACCESS_COPY[locale].platformAccess.accessModule;
    const label = templateLabel(locale, 'finance');
    expect(document.body.textContent).toContain(copy.revokeRole.replace('{value}', label));
    expect(document.body.textContent).not.toContain(copy.revokeRole.replace('{value}', 'finance'));
    const confirm = screen.getAllByRole('button', { name: revokeLabel });
    fireEvent.click(confirm[confirm.length - 1]!);

    await waitFor(() => expect(revoke).toHaveBeenCalled());
    await waitFor(() =>
      expect(toast).toHaveBeenCalledWith(expect.stringContaining(templateLabel(locale, 'finance')), 'good'),
    );
    const message = String(toast.mock.calls.find(([, kind]) => kind === 'good')![0]);
    if (locale === 'ar') expect(message).not.toMatch(/Finance/);
    fireEvent.click(await screen.findByTestId('access-tab-assignments'));
    const evidence = await screen.findByTestId('rbac-assignment-mutation-evidence');
    expect(evidence).toHaveTextContent(copy.role2.replace('{roleLabel}', label));
  });

  it('names the role, not its key, in the deactivate modal title', async () => {
    const copy = ACCESS_COPY[locale].platformAccess.accessModule;
    const label = templateLabel(locale, 'ops_admin');
    renderAccess(locale);
    fireEvent.click(await screen.findByTestId('access-tab-roles'));
    const pane = await screen.findByTestId('access-roles-pane');
    fireEvent.click((await within(pane).findAllByText(/^ops_admin$/))[0]!);
    await screen.findByTestId('rbac-role-drawer-body');
    fireEvent.click((await screen.findAllByRole('button', { name: copy.deactivate }))[0]!);
    await waitFor(() =>
      expect(document.body.textContent).toContain(copy.deactivateRole.replace('{value}', label)),
    );
    expect(document.body.textContent).not.toContain(copy.deactivateRole.replace('{value}', 'ops_admin'));
  });

  it('names the template, not its key, on its Apply button, the apply title and the apply evidence', async () => {
    const copy = ACCESS_COPY[locale].platformAccess.accessModule;
    const label = templateLabel(locale, 'warehouse_operator');
    const ds = await import('@/lib/data-source');
    vi.spyOn(ds, 'provision_rbac_roles_from_templates_v1').mockResolvedValue({
      ok: true,
      rbac_role_id: 'rol_test_2298',
      rbac_roles: [{ template_key: 'warehouse_operator', role_id: 'rol_test_2298', created: true }],
      organization_id: 'org_rashed',
      template_keys: ['warehouse_operator'],
      correlation_id: 'cor_test_2298',
    } as never);
    renderAccess(locale);
    fireEvent.click(await screen.findByTestId('access-tab-templates'));
    const applyWrap = await screen.findByTestId('rbac-template-apply-warehouse_operator');
    const applyButton = within(applyWrap).getByRole('button');
    expect(applyButton).toHaveAccessibleName(copy.apply2.replace('{value}', label));
    expect(applyButton.textContent?.trim()).toBe(copy.apply2.replace('{value}', label));
    await waitFor(() => expect(applyButton).not.toBeDisabled());
    fireEvent.click(applyButton);

    await screen.findByTestId('rbac-template-apply-body');
    expect(document.body.textContent).toContain(copy.applyTemplate.replace('{value}', label));
    expect(document.body.textContent).not.toContain(
      copy.applyTemplate.replace('{value}', 'warehouse_operator'),
    );
    const confirm = screen.getAllByRole('button', { name: copy.apply });
    fireEvent.click(confirm[confirm.length - 1]!);

    const evidence = await screen.findByTestId('rbac-template-apply-evidence');
    expect(evidence).toHaveTextContent(label);
    expect(evidence).not.toHaveTextContent(/warehouse_operator/);
  });

  it('labels grant options by catalog label or stored name, isolated in Arabic, and keeps the role id as the value', async () => {
    renameFinanceRole();
    renderAccess(locale);
    fireEvent.click(await screen.findByTestId('access-tab-assignments'));
    const grantButton = (await screen.findByTestId('rbac-grant-role-btn')).querySelector('button')!;
    await waitFor(() => expect(grantButton).not.toBeDisabled());
    fireEvent.click(grantButton);
    const select = (await screen.findByTestId('rbac-grant-role-select')) as HTMLSelectElement;
    const options = Array.from(select.options);
    const opsAdmin = options.find((option) => option.value === 'rol_8a3c1f04-0001-4000-8000-000000000001')!;
    const finance = options.find((option) => option.value === 'rol_8a3c1f04-0001-4000-8000-000000000002')!;
    const seededLabel = templateLabel(locale, 'ops_admin');
    if (locale === 'ar') {
      expect(opsAdmin.textContent).toBe(`${FSI}${seededLabel}${PDI} · ${FSI}ops_admin${PDI}`);
      expect(finance.textContent).toBe(`${FSI}${RENAMED_ROLE}${PDI} · ${FSI}finance${PDI}`);
    } else {
      expect(opsAdmin.textContent).toBe(`${seededLabel} · ops_admin`);
      expect(finance.textContent).toBe(`${RENAMED_ROLE} · finance`);
    }
  });
});

describe('Console V2 build catalogs (#2298)', () => {
  it('ships the shared role_template catalog in the build-time subset of the shared UI messages', () => {
    const viteConfig = readFileSync(path.resolve(__dirname, '../../../../vite.config.ts'), 'utf8');
    expect(viteConfig).toMatch(/role_template: roleTemplateValues/);
  });
});
