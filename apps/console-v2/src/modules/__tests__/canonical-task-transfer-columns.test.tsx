import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { migrateViewStashColumnKeys } from '@/components/DataTable';
import * as ds from '@/lib/data-source';
// @ts-expect-error - seed-raw/*.js has no declaration file by design
import { ui_read_registry as SEED_RESOURCE_REGISTRY } from '@/lib/seed-raw/registry.js';
// @ts-expect-error - seed-raw/*.js has no declaration file by design
import { warehouse_transfers as SEED_WAREHOUSE_TRANSFERS } from '@/lib/seed-raw/warehouse.js';
import { TasksTab } from '@/modules/operate/shipment-tabs';
import type { Shipment } from '@/modules/operate/shipments';
import { WarehouseModule } from '@/modules/platform/warehouse';
import { renderWithProviders } from '@/test/render';
import { ownViewKey } from '@/test/helpers/saved-view';

const REAL_LIST = ds.ui_list_resource_v1;

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.removeItem(ownViewKey('warehouse_transfers'));
  document.body.style.pointerEvents = '';
  window.history.pushState(null, '', '/');
});

describe('canonical task references and warehouse transfer columns (#632)', () => {
  it('renders canonical task ref and id in TasksTab without TSK- synthesis', async () => {
    vi.spyOn(ds, 'ui_list_resource_v1').mockImplementation(async (resource, opts) => {
      if (resource === 'tasks') {
        return {
          rows: [
            {
              id: 'a1b2c3d4-0000-4000-8000-000000000111',
              reference: 'REF-TASK-901',
              task_type: 'dispatch_exception_review',
              task_type_key: 'dispatch_exception_review',
              status: 'open',
              sla_due_at: '2026-05-08T10:00:00Z',
            },
            {
              id: 'f9e8d7c6-0000-4000-8000-000000000222',
              task_type: 'shipment_amend_review',
              task_type_key: 'shipment_amend_review',
              status: 'in_progress',
              sla_due_at: '2026-05-08T12:00:00Z',
            },
          ],
          total: 2,
          page: 0,
          page_size: 100,
        };
      }
      return REAL_LIST(resource, opts);
    });

    const shipment: Shipment = {
      id: 'shp_live_task_ref_check',
      tracking_number: 'SHP-LIVE-901',
      status: 'pending',
      service_type: 'standard',
    };

    renderWithProviders(<TasksTab shipment={shipment} />, { capabilities: ['all'] });

    expect(await screen.findByText('REF-TASK-901')).toBeInTheDocument();
    expect(screen.getByText('Task #000222')).toBeInTheDocument();
    expect(document.body.textContent ?? '').not.toMatch(/TSK-/);
  });

  it('renders canonical transfer columns and migrates legacy saved views once', async () => {
    localStorage.setItem(
      ownViewKey('warehouse_transfers'),
      JSON.stringify({
        activeViewId: 'ops_custom',
        views: {
          default: {
            name: 'Default',
            sort: 'transfer_id',
            cols: {
              origin_hub: { hidden: false },
            },
          },
          ops_custom: {
            name: 'Jeddah outbound',
            sort: 'transfer_id',
            sortDir: 'asc',
            filters: {
              origin_hub: { op: 'eq', value: 'BR-JED-LIVE' },
            },
            cols: {
              destination_hub: { hidden: true },
            },
          },
        },
      }),
    );

    vi.spyOn(ds, 'ui_list_resource_v1').mockImplementation(async (resource, opts) => {
      if (resource === 'warehouse_transfer_summary') {
        return {
          rows: [
            {
              id: '00000000-0000-4000-8000-000000000901',
              organization_id: 'org_live_wh',
              transfer_code: 'WTR-LIVE-901',
              from_branch_id: 'BR-JED-LIVE',
              to_branch_id: 'BR-RUH-LIVE',
              status: 'in_transit',
              item_count: 24,
              received_count: 0,
              variance_count: 24,
              variance_flag: false,
              posted_at: '2026-05-08T08:00:00Z',
              updated_at: '2026-05-08T08:00:00Z',
            },
            {
              id: '00000000-0000-4000-8000-000000000902',
              organization_id: 'org_live_wh',
              transfer_code: 'WTR-LIVE-902',
              from_branch_id: 'BR-DMM-LIVE',
              to_branch_id: 'BR-RUH-LIVE',
              status: 'received',
              item_count: 10,
              received_count: 10,
              variance_count: 0,
              variance_flag: false,
              posted_at: '2026-05-08T09:00:00Z',
              updated_at: '2026-05-08T09:00:00Z',
            },
          ],
          total: 2,
          page: 0,
          page_size: 200,
        };
      }
      return REAL_LIST(resource, opts);
    });

    renderWithProviders(<WarehouseModule />, { capabilities: ['all'] });

    // The board shows every transfer; the saved filter belongs to the list.
    await userEvent.setup().click(await screen.findByTestId('warehouse-view-board'));
    expect(await screen.findByText('BR-JED-LIVE → BR-RUH-LIVE')).toBeInTheDocument();
    expect(screen.getByText('BR-DMM-LIVE → BR-RUH-LIVE')).toBeInTheDocument();
    await userEvent.setup().click(screen.getByTestId('warehouse-view-list'));

    const table = await waitFor(() => {
      const node = document.querySelector('.dt__table') as HTMLElement | null;
      expect(node).not.toBeNull();
      return node as HTMLElement;
    });

    expect(within(table).getByText('WTR-LIVE-901')).toBeInTheDocument();
    expect(within(table).queryByText('WTR-LIVE-902')).toBeNull();
    expect(within(table).queryByText('Destination')).toBeNull();

    const migratedRaw = localStorage.getItem(ownViewKey('warehouse_transfers'));
    expect(migratedRaw).toBeTruthy();
    interface MigratedView {
      sort?: string | null;
      filters?: Record<string, unknown>;
      cols?: Record<string, { hidden?: boolean }>;
    }
    const migrated = JSON.parse(migratedRaw!) as { views: Record<string, MigratedView> };
    expect(migrated.views.default?.sort).toBe('transfer_code');
    expect(migrated.views.ops_custom?.sort).toBe('transfer_code');
    expect(migrated.views.ops_custom?.filters).toEqual({
      from_branch_id: { op: 'eq', value: 'BR-JED-LIVE' },
    });
    expect(migrated.views.ops_custom?.cols?.to_branch_id).toEqual({ hidden: true });
    expect(migratedRaw).not.toContain('transfer_id');
    expect(migratedRaw).not.toContain('origin_hub');
    expect(migratedRaw).not.toContain('destination_hub');
  });

  it('migrates legacy saved-view keys once and preserves existing canonical keys', () => {
    const keyMap = {
      transfer_id: 'transfer_code',
      origin_hub: 'from_branch_id',
      destination_hub: 'to_branch_id',
      task_id: 'id',
    };

    const firstPass = migrateViewStashColumnKeys(
      {
        activeViewId: 'default',
        views: {
          default: {
            name: 'Default',
            sort: 'task_id',
            groupBy: 'origin_hub',
            filters: {
              origin_hub: { op: 'eq', value: 'LEGACY' },
              from_branch_id: { op: 'eq', value: 'CANONICAL' },
              destination_hub: { op: 'eq', value: 'RUH-N' },
            },
            cols: {
              transfer_id: { hidden: true },
              destination_hub: { hidden: false },
            },
          },
        },
      },
      keyMap,
    );

    expect(firstPass.changed).toBe(true);
    expect(firstPass.stash.views?.default).toEqual({
      name: 'Default',
      sort: 'id',
      groupBy: 'from_branch_id',
      filters: {
        from_branch_id: { op: 'eq', value: 'CANONICAL' },
        to_branch_id: { op: 'eq', value: 'RUH-N' },
      },
      cols: {
        transfer_code: { hidden: true },
        to_branch_id: { hidden: false },
      },
    });

    const secondPass = migrateViewStashColumnKeys(firstPass.stash, keyMap);
    expect(secondPass.changed).toBe(false);
    expect(secondPass.stash).toEqual(firstPass.stash);
  });

  it('removes legacy transfer aliases and TSK- synthesis from seed and normalizers', async () => {
    const seedRows = SEED_WAREHOUSE_TRANSFERS as Array<Record<string, unknown>>;
    expect(seedRows.length).toBeGreaterThan(0);
    for (const row of seedRows) {
      expect(typeof row.transfer_code).toBe('string');
      expect(typeof row.from_branch_id).toBe('string');
      expect(typeof row.to_branch_id).toBe('string');
      expect(row).not.toHaveProperty('transfer_id');
      expect(row).not.toHaveProperty('origin_hub');
      expect(row).not.toHaveProperty('destination_hub');
    }

    const projected = await REAL_LIST<Record<string, unknown>>('warehouse_transfer_summary');
    expect(projected.rows.length).toBeGreaterThan(0);
    for (const row of projected.rows) {
      expect(typeof row.transfer_code).toBe('string');
      expect(typeof row.from_branch_id).toBe('string');
      expect(typeof row.to_branch_id).toBe('string');
      expect(row).not.toHaveProperty('transfer_id');
      expect(row).not.toHaveProperty('origin_hub');
      expect(row).not.toHaveProperty('destination_hub');
    }

    const registry = SEED_RESOURCE_REGISTRY as Record<string, { columns: Array<{ key: string }> }>;
    const transferColKeys = registry.warehouse_transfers.columns.map((c) => c.key);
    expect(transferColKeys).toEqual(
      expect.arrayContaining(['transfer_code', 'from_branch_id', 'to_branch_id']),
    );
    expect(transferColKeys).not.toContain('transfer_id');
    expect(transferColKeys).not.toContain('origin_hub');
    expect(transferColKeys).not.toContain('destination_hub');

    const taskColKeys = registry.tasks.columns.map((c) => c.key);
    expect(taskColKeys).toContain('id');
    expect(taskColKeys).not.toContain('task_id');

    const tasksNormalizerSource = readFileSync('src/lib/data-source/tasks.ts', 'utf8');
    expect(tasksNormalizerSource).not.toContain('TSK-');
    const amendCancelSource = readFileSync('src/modules/operate/amend-cancel.tsx', 'utf8');
    expect(amendCancelSource).not.toContain('TSK-');
  });
});
