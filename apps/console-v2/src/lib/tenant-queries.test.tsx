import { QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeQueryClient } from '../test/render';
import type { TenantDirectoryCursor, TenantDirectoryQuery } from './data-source/tenants';
import { usePlatformTenantDetail, usePlatformTenantPages, usePlatformTenants } from './tenant-queries';

const { list, detail } = vi.hoisted(() => ({ list: vi.fn(), detail: vi.fn() }));
vi.mock('./data-source/tenants', () => ({
  ui_platform_tenants_v1: list,
  ui_platform_tenant_detail_v1: detail,
}));

const filters = {
  group: 'total',
  search: 'demo',
  lifecycle_status: 'closed',
  billing_status: 'active',
} as const;
const cursor: TenantDirectoryCursor = {
  sort_key: 'name',
  sort_direction: 'asc',
  sort_value: 'Demo A',
  id: 'a',
};
const pending = { id: 'b', lifecycle_status: 'closed', erase_pending: true };
const erased = { ...pending, lifecycle_status: 'erased', erase_pending: false };
const legacy = { id: 'a', lifecycle_status: 'closed' };

function wrapper() {
  const client = makeQueryClient();
  return ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
}

async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

describe('tenant erasure polling', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.resetAllMocks();
  });

  it('refreshes matching first-page counts when the only pending row leaves page two', async () => {
    let done = false;
    list.mockImplementation(async (options: TenantDirectoryQuery) =>
      options.cursor
        ? { tenants: done ? [] : [pending], counts: null }
        : { tenants: [legacy], counts: { total: done ? 1 : 2 }, next_cursor: cursor },
    );
    const { result } = renderHook(
      () => {
        usePlatformTenants({ search: 'unrelated' }, null, true);
        return usePlatformTenants(filters, cursor, true);
      },
      { wrapper: wrapper() },
    );
    await advance(1);
    expect(result.current.query.data?.tenants).toEqual([pending]);
    expect(result.current.counts?.total).toBe(2);
    list.mockClear();
    done = true;
    await advance(60_000);
    expect(result.current.query.data?.tenants).toEqual([]);
    expect(result.current.counts?.total).toBe(1);
    expect(list).toHaveBeenCalledWith({ ...filters, cursor, limit: 50 });
    expect(list).toHaveBeenCalledWith({ ...filters, cursor: null, limit: 50 });
    await advance(120_000);
    expect(list).toHaveBeenCalledTimes(2);
  });

  it('refreshes each pending page once per minute and stops when the directory is disabled', async () => {
    list.mockImplementation(async (options: TenantDirectoryQuery) => ({
      tenants: [{ ...pending, id: options.cursor ? 'b' : 'a' }],
    }));
    const { rerender } = renderHook((enabled) => usePlatformTenants(filters, cursor, enabled), {
      initialProps: true,
      wrapper: wrapper(),
    });
    await advance(1);
    list.mockClear();
    await advance(60_000);
    expect(list).toHaveBeenCalledWith({ ...filters, cursor, limit: 50 });
    expect(list).toHaveBeenCalledWith({ ...filters, cursor: null, limit: 50 });
    rerender(false);
    await advance(120_000);
    expect(list).toHaveBeenCalledTimes(2);
  });

  it('polls page one once per interval, without refreshing a nonpending cursor page', async () => {
    list.mockImplementation(async (options: TenantDirectoryQuery) => ({
      tenants: options.cursor ? [legacy] : [pending],
    }));
    const { rerender } = renderHook(
      (after: TenantDirectoryCursor | null) => usePlatformTenants(filters, after, true),
      { initialProps: null as TenantDirectoryCursor | null, wrapper: wrapper() },
    );
    await advance(60_001);
    expect(list).toHaveBeenCalledTimes(2);
    rerender(cursor);
    await advance(60_000);
    expect(list).toHaveBeenCalledTimes(4);
    expect(list).toHaveBeenLastCalledWith({ ...filters, cursor: null, limit: 50 });
  });

  it('polls all loaded picker pages and pending detail, then stops both after completion', async () => {
    let row = pending;
    list.mockImplementation(async (options: TenantDirectoryQuery) =>
      options.cursor ? { tenants: [row], next_cursor: null } : { tenants: [legacy], next_cursor: cursor },
    );
    detail.mockImplementation(async () => ({ tenant: row }));
    const { result } = renderHook(
      () => {
        const picker = usePlatformTenantPages('demo', true);
        const detail = usePlatformTenantDetail('b');
        return {
          pages: picker.data?.pages,
          fetchNextPage: picker.fetchNextPage,
          tenant: detail.data?.tenant,
        };
      },
      { wrapper: wrapper() },
    );
    await advance(1);
    await act(async () => {
      await result.current.fetchNextPage();
    });
    await advance(1);
    expect(result.current.pages?.[1]?.tenants).toEqual([pending]);
    expect(result.current.tenant).toEqual(pending);
    row = erased;
    await advance(60_000);
    expect(result.current.pages?.[1]?.tenants).toEqual([erased]);
    expect(result.current.tenant).toEqual(erased);
    await advance(120_000);
    expect(list).toHaveBeenCalledTimes(4);
    expect(list).toHaveBeenNthCalledWith(3, { search: 'demo', cursor: null, limit: 50 });
    expect(list).toHaveBeenNthCalledWith(4, { search: 'demo', cursor, limit: 50 });
    expect(detail.mock.calls).toEqual([['b'], ['b']]);
  });

  it('does not poll legacy, false or non-boolean flags or disabled directories', async () => {
    list.mockResolvedValue({ tenants: [legacy, erased, { ...legacy, erase_pending: 'false' }] });
    detail.mockResolvedValue({ tenant: legacy });
    renderHook(
      () => {
        usePlatformTenants(filters, cursor, true);
        usePlatformTenants({ search: 'disabled' }, cursor, false);
        usePlatformTenantPages('demo', true);
        usePlatformTenantPages('disabled', false);
        usePlatformTenantDetail('a');
      },
      { wrapper: wrapper() },
    );
    await advance(120_000);
    expect(list).toHaveBeenCalledTimes(3);
    expect(detail).toHaveBeenCalledTimes(1);
  });
});
