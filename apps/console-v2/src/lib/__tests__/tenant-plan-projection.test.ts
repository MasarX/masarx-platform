import { beforeEach, describe, expect, it } from 'vitest';
import {
  resetTenantSeed,
  ui_platform_tenant_detail_v1,
  ui_platform_tenants_v1,
  ui_tenant_account_v1,
} from '../data-source/tenants';

describe('Tenant plan projection', () => {
  beforeEach(() => resetTenantSeed());

  it('keeps subscription status independent of organization billing and omits commercial details', async () => {
    const { tenants } = await ui_platform_tenants_v1();
    const subscribed = tenants.find((row) => row.id === 'org_swift');
    expect(subscribed?.billing_status).toBe('active');
    expect(subscribed?.plan_summary).toEqual({
      plan_name_en: 'Launch',
      plan_name_ar: 'الانطلاق',
      status: 'trialing',
      entitlement_mode: 'log_only',
    });
    const detail = await ui_platform_tenant_detail_v1('org_swift');
    expect(detail.tenant.plan_summary).toEqual(subscribed?.plan_summary);
    expect(tenants.find((row) => row.id === 'org_rashed')?.plan_summary).toBeNull();
  });

  it('does not send directory billing fields through the tenant account adapter', async () => {
    const { tenant } = await ui_tenant_account_v1();
    expect(tenant.id).toBe('org_rashed');
    expect(tenant).not.toHaveProperty('plan_summary');
    expect(tenant).not.toHaveProperty('billing_status');
  });
});
