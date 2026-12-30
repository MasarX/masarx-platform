import { describe, expect, it } from 'vitest';
import {
  DEFAULT_TENANT_BRANDING,
  resolveTenantBranding,
  validateTenantBrandingConfig,
} from '@masarx/config/tenant-branding';

describe('tenant branding resolver', () => {
  it('resolves independent organization branding rows for A/B switching', () => {
    const orgA = resolveTenantBranding({
      organizationId: 'org_a',
      name: 'A Logistics',
      primary_color: '#123456',
      secondary_color: '#ffffff',
      default_currency: 'AED',
      locale: 'en',
    });
    const orgB = resolveTenantBranding({
      organizationId: 'org_b',
      name: 'B Express',
      primary_color: '#0f766e',
      secondary_color: '#1d4ed8',
      default_currency: 'SAR',
      locale: 'ar',
    });

    expect(orgA).toMatchObject({
      organizationId: 'org_a',
      orgName: 'A Logistics',
      defaultCurrency: 'AED',
      locale: 'en',
    });
    expect(orgB).toMatchObject({
      organizationId: 'org_b',
      orgName: 'B Express',
      defaultCurrency: 'SAR',
      locale: 'ar',
    });
    expect(orgA).not.toEqual(orgB);
  });

  it('fails closed to the complete safe fallback when a row is invalid', () => {
    expect(resolveTenantBranding({ name: 'Unsafe', primary_color: '#777777' })).toEqual(
      DEFAULT_TENANT_BRANDING,
    );
    expect(resolveTenantBranding({ name: 'Unsafe', logoUrl: 'javascript:alert(1)' })).toEqual(
      DEFAULT_TENANT_BRANDING,
    );
  });

  it('chooses a readable foreground token for both light and dark colors', () => {
    const branding = resolveTenantBranding({ primaryColor: '#ffffff', accentColor: '#111827' });

    expect(branding.primaryInk).toBe('#111827');
    expect(branding.accentInk).toBe('#ffffff');
  });

  it('preserves Arabic locale and organization text for RTL rendering', () => {
    const branding = resolveTenantBranding({
      organizationId: 'org_ar',
      orgName: 'شركة المسار',
      locale: 'ar',
      defaultCurrency: 'SAR',
    });

    expect(branding).toMatchObject({ orgName: 'شركة المسار', locale: 'ar', defaultCurrency: 'SAR' });
  });

  it('retains safe fallback branding for omitted optional fields', () => {
    const branding = resolveTenantBranding(
      { name: 'Fallback Logistics' },
      {
        logoUrl: 'https://cdn.example.test/logo.svg',
        supportUrl: 'https://support.example.test',
        supportEmail: 'help@example.test',
        primaryColor: '#123456',
        accentColor: '#0f766e',
      },
    );

    expect(branding).toMatchObject({
      orgName: 'Fallback Logistics',
      logoUrl: 'https://cdn.example.test/logo.svg',
      supportUrl: 'https://support.example.test/',
      supportEmail: 'help@example.test',
    });
  });

  it('rejects an output contract with inaccessible foreground contrast', () => {
    expect(
      validateTenantBrandingConfig({
        ...DEFAULT_TENANT_BRANDING,
        primaryInk: DEFAULT_TENANT_BRANDING.primaryColor,
      }),
    ).toBe(false);
  });
});
