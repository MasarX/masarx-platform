// mapping-delete-reasons.arabic.test.tsx: the disabled Delete mapping action explains its reason in Arabic,
// with each dependency count in its own plural form (#2301). Expected sentences are typed by hand.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '@/test/render';
import { MappingModule } from '@/modules/integrations/mapping';
import * as apiMod from '@/lib/api';
import { typedSpy, type TypedSpy } from '@/test/helpers/typed-spy';
import ar from '@/lib/seed-raw/i18n/areas/ar/integrations-mapping';
import arShell from '@/lib/seed-raw/i18n/areas/ar/shell';

const TENANT_IDENTITY = {
  capabilities: ['all'],
  user: {
    access_scope_type: 'tenant' as const,
    access_scope_id: null,
    organization_id: 'org_rashed',
  },
  scope: { tenant: { id: 'org_rashed', label: 'Rashed Logistics', rank: 2 as const } },
};

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function mappingRow(id: string, label: string) {
  return {
    id,
    organization_id: 'org_rashed',
    mapping_type: 'webhook_inbound',
    mapping_key: id,
    mapping_config: { label, target: 'shipments.create', enabled: true },
    updated_at: '2026-05-24T00:00:00.000Z',
  };
}

function page<T>(rows: T[]) {
  return { rows, total: rows.length, page: 1, page_size: 25 };
}

async function openDeleteAction(label: string): Promise<HTMLElement> {
  const user = userEvent.setup();
  renderWithProviders(<MappingModule />, { locale: 'ar', identity: TENANT_IDENTITY });
  const row = await waitFor(() => {
    const el = screen.getByText(label).closest('tr');
    expect(el).toBeTruthy();
    return el as HTMLElement;
  });
  await user.click(
    within(row).getByRole('button', { name: new RegExp(escapeRegExp(arShell.shell.table.rowActions)) }),
  );
  const deleteLabel = escapeRegExp(ar.integrationsMapping.mappingModule.deleteMapping2);
  return screen.findByRole('option', { name: new RegExp(`^${deleteLabel}`) });
}

describe('MappingModule delete reasons in Arabic', () => {
  let deleteSpy: TypedSpy<typeof apiMod, 'ui_delete_mapping_config_v1'>;
  beforeEach(() => {
    window.history.pushState(null, '', '/integrations/mapping');
    deleteSpy = typedSpy(apiMod, 'ui_delete_mapping_config_v1');
    vi.spyOn(apiMod, 'isConsoleSeedModeEnabled').mockReturnValue(false);
  });
  afterEach(() => {
    deleteSpy.mockRestore();
    vi.restoreAllMocks();
  });

  it('names each live dependency in its Arabic plural form', async () => {
    const originalList = apiMod.ui_list_resource_v1;
    vi.spyOn(apiMod, 'ui_list_resource_v1').mockImplementation(
      async (resource: string, opts?: apiMod.ListOpts) => {
        if (resource === 'mapping_configs')
          return page([mappingRow('mc_delete_bound_guard', 'Delete bound guard')]);
        if (resource === 'mapping_config_directory') {
          return page([
            {
              id: 'mc_delete_bound_guard',
              organization_id: 'org_rashed',
              target: 'shipments.create',
              rules_count: 2,
              source_count: 1,
              rule_usage_count: 2,
              api_route_count: 1,
              is_in_use: true,
              has_rules: true,
            },
          ]);
        }
        if (resource === 'webhook_source_directory') {
          return page([
            {
              id: 'src_delete_bound_guard',
              organization_id: 'org_rashed',
              source_label: 'Delete bound source',
              mapping_config_id: 'mc_delete_bound_guard',
              enabled: true,
              active_rule_count: 2,
              rule_count: 2,
            },
          ]);
        }
        return originalList(resource, opts);
      },
    );

    const deleteAction = await openDeleteAction('Delete bound guard');
    expect(deleteAction).toHaveClass('is-disabled');
    expect(deleteAction).toHaveTextContent(
      'أزل هذه الاعتماديات قبل حذف هذا التحويل: مصدر واحد، وقاعدتان، ومسار API واحد.',
    );
    expect(deleteAction.textContent).not.toMatch(/Remove|sources|rules|API routes/);
    expect(deleteSpy).not.toHaveBeenCalled();
  });

  it('asks for usage confirmation in Arabic while usage is unknown', async () => {
    const originalList = apiMod.ui_list_resource_v1;
    vi.spyOn(apiMod, 'ui_list_resource_v1').mockImplementation(
      async (resource: string, opts?: apiMod.ListOpts) => {
        if (resource === 'mapping_configs')
          return page([mappingRow('mc_delete_unknown_usage', 'Delete unknown usage')]);
        if (resource === 'mapping_config_directory' || resource === 'webhook_source_directory')
          return page([]);
        return originalList(resource, opts);
      },
    );

    const deleteAction = await openDeleteAction('Delete unknown usage');
    expect(deleteAction).toHaveClass('is-disabled');
    expect(deleteAction).toHaveTextContent('يلزم تأكيد الاستخدام قبل إزالة هذا التحويل.');
    expect(deleteAction.textContent).not.toMatch(/Usage confirmation/);
    expect(deleteSpy).not.toHaveBeenCalled();
  });
});
