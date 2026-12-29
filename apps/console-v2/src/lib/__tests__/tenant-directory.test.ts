import { beforeEach, describe, expect, it } from 'vitest';
import {
  resetTenantSeed,
  ui_platform_tenants_v1,
} from '../data-source/tenants';

describe('tenant directory adapter', () => {
  beforeEach(() => resetTenantSeed());

  it('applies server-shaped search and lifecycle filters in seed mode', async () => {
    const result = await ui_platform_tenants_v1({ search: 'najd', lifecycle_status: 'suspended' });
    expect(result.tenants).toHaveLength(1);
    expect(result.tenants[0]).toMatchObject({ name: 'Najd Couriers', lifecycle_status: 'suspended' });
    expect(result.has_more).toBe(false);
  });

  it('continues with a stable cursor without repeating the first page', async () => {
    const first = await ui_platform_tenants_v1({ limit: 1 });
    expect(first.tenants).toHaveLength(1);
    expect(first.next_cursor).toBeTruthy();
    const second = await ui_platform_tenants_v1({ limit: 1, cursor: first.next_cursor });
    expect(second.tenants).toHaveLength(1);
    expect(second.tenants[0]?.id).not.toBe(first.tenants[0]?.id);
    expect(second.tenants[0]?.name.localeCompare(first.tenants[0]?.name ?? '')).toBeGreaterThanOrEqual(0);
  });
});
