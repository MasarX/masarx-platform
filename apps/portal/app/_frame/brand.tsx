import type { TenantBrandingConfig } from "@masarx/config/tenant-branding";

/** The MasarX mark: a route between two stops. */
export function BrandMark({ size = 24, branding }: { size?: number; branding?: TenantBrandingConfig }) {
  if (branding?.logoUrl) return <img src={branding.logoUrl} alt="" width={size} height={size} className="shrink-0 rounded-[5px] object-contain" />;
  return (
    <svg aria-hidden="true" viewBox="0 0 20 20" width={size} height={size} className="shrink-0">
      <rect width="20" height="20" rx="5.5" fill="var(--action, #2563eb)" />
      <path d="M5 14.5V6.5l5 5 5-5v8" fill="none" stroke="var(--action-ink, #fff)" strokeWidth="2.3" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}
