// The All records data source: what each read and write sends, and what a refusal does.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ rpc: vi.fn() }));
vi.mock('../supabase', () => ({
  getSupabaseClient: () => ({
    schema: () => ({ rpc: mocks.rpc }),
    rpc: mocks.rpc,
    auth: { getSession: () => Promise.resolve({ data: { session: { access_token: 'test' } } }) },
  }),
  __resetSupabaseClientForTests: vi.fn(),
  rpc: vi.fn(),
}));

const ID = '00000000-0000-4000-8000-000000000001';
let answers: unknown[] = [];
const answer = (data: unknown) => answers.push({ data, error: null });

describe('records data source', () => {
  beforeEach(() => {
    vi.resetModules();
    answers = [];
    mocks.rpc.mockReset();
    // The registry loads in the background; it must not take an answer meant for the call under test.
    mocks.rpc.mockImplementation((name: string) =>
      Promise.resolve(name === 'ui_read_registry_v1' ? { data: {}, error: null } : answers.shift()),
    );
  });
  afterEach(() => vi.unstubAllEnvs());

  it('sends filters, sort and page to the server and returns its totals', async () => {
    const records = await import('../data-source/records');
    answer({ items: [{ id: ID }], total: 900, total_is_estimate: true });
    const page = await records.listRecords('vehicle_documents', {
      filters: [{ key: 'status', op: 'eq', value: 'verified' }],
      sort: { key: 'expires_at', dir: 'asc' },
      limit: 50,
      offset: 100,
    });
    expect(mocks.rpc).toHaveBeenCalledWith('ui_list_resource_v1', {
      p_resource: 'vehicle_documents',
      p_filters: { op: 'and', rules: [{ key: 'status', op: 'eq', value: 'verified' }] },
      p_limit: 50,
      p_offset: 100,
      p_sort: { key: 'expires_at', direction: 'asc' },
    });
    expect(page).toEqual({ rows: [{ id: ID }], total: 900, isEstimate: true });
  });

  it('reads one record by id, and by filter when the id is not a UUID', async () => {
    const records = await import('../data-source/records');
    answer({ id: ID });
    expect(await records.getRecord('vehicle_documents', ID)).toEqual({ id: ID });
    expect(mocks.rpc).toHaveBeenCalledWith('ui_get_resource_v1', {
      p_resource: 'vehicle_documents',
      p_id: ID,
    });
    answer({ items: [], total: 0 });
    expect(await records.getRecord('vehicle_documents', 'code-1')).toBeNull();
    expect(mocks.rpc).toHaveBeenCalledWith(
      'ui_list_resource_v1',
      expect.objectContaining({
        p_filters: { op: 'and', rules: [{ key: 'id', op: 'eq', value: 'code-1' }] },
      }),
    );
  });

  it('exports every page', async () => {
    const records = await import('../data-source/records');
    const rows = Array.from({ length: 200 }, (_, id) => ({ id }));
    answer({ items: rows, total: 201 });
    answer({ items: [{ id: 200 }], total: 201 });
    const result = await records.exportRecords('vehicle_documents', {});
    expect(result.rows).toHaveLength(201);
    expect(result.isCut).toBe(false);
    expect(mocks.rpc).toHaveBeenCalledWith(
      'ui_list_resource_v1',
      expect.objectContaining({ p_offset: 200, p_limit: 200 }),
    );
  });

  it('sends only the change on update and returns the row the server read back', async () => {
    const { updateResource } = await import('../data-source/resource-update');
    answer({ id: ID, issuer: 'New' });
    expect(await updateResource('vehicle_documents', ID, { issuer: 'New' })).toEqual({
      id: ID,
      issuer: 'New',
    });
    expect(mocks.rpc).toHaveBeenCalledWith('ui_update_resource_v1', {
      p_resource: 'vehicle_documents',
      p_id: ID,
      p_patch: { issuer: 'New' },
    });
  });

  it('raises when the server refuses an update or answers nothing', async () => {
    const { updateResource } = await import('../data-source/resource-update');
    answers.push({ data: null, error: { code: '42501', message: 'capability denied' } });
    await expect(updateResource('vehicle_documents', ID, { issuer: 'New' })).rejects.toThrow(
      /capability denied/,
    );
    answer(null);
    await expect(updateResource('vehicle_documents', ID, { issuer: 'New' })).rejects.toThrow();
  });

  it('sends the whole group when the order changes', async () => {
    const records = await import('../data-source/records');
    answer({ ok: true });
    await records.reorderRecords('workflow_template_steps', ['b', 'a']);
    expect(mocks.rpc).toHaveBeenCalledWith('ui_reorder_resource_v1', {
      p_resource: 'workflow_template_steps',
      p_ids: ['b', 'a'],
    });
  });

  it('reads filter choices, shared views and related lists', async () => {
    const records = await import('../data-source/records');
    answer({ operators: [{ key: 'eq', label: 'Equals' }] });
    expect(await records.listFilterOperators()).toEqual([{ key: 'eq', label: 'Equals' }]);
    answer(['verified']);
    expect(await records.listFilterValues('vehicle_documents', 'status', ' ver ')).toEqual(['verified']);
    expect(mocks.rpc).toHaveBeenCalledWith('ui_filter_distinct_values_v1', {
      p_resource: 'vehicle_documents',
      p_filter_key: 'status',
      p_query: 'ver',
      p_limit: 25,
    });
    answer({
      views: {
        due: {
          label: 'Due',
          filters: { status: 'submitted' },
          sort: { key: 'expires_at', direction: 'desc' },
          columns: { hidden: ['issuer'], order: ['status'] },
        },
      },
    });
    expect(await records.listSharedViews('vehicle_documents')).toEqual([
      {
        id: 'due',
        label: 'Due',
        filters: [{ key: 'status', op: 'eq', value: 'submitted' }],
        sort: { key: 'expires_at', dir: 'desc' },
        hidden: ['issuer'],
        order: ['status'],
      },
    ]);
    answer([
      { resource: 'tasks', label: 'Tasks', filter_key: ['resource_id'], from: ['id'] },
      { resource: 'broken' },
    ]);
    expect(await records.listRelatedResources('vehicle_documents')).toEqual([
      {
        resource: 'tasks',
        label: 'Tasks',
        label_ar: undefined,
        keys: [{ filter: 'resource_id', from: 'id' }],
      },
    ]);
  });
});
