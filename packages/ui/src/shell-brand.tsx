"use client";

import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import { createUiClient } from "@masarx/api";
import { resolveTenantBranding, type TenantBrandingConfig } from "@masarx/config/tenant-branding";
import { resolveTrustedExternalDataUrl } from "./url-guard";
import { BrandMark } from "./brand-mark";
import { cn } from "./utils";

export type ShellBranding = TenantBrandingConfig & { profileUserId?: string };

type BrandProps = { appName: string; branding?: ShellBranding; compact?: boolean };

export function ShellBrand(props: BrandProps) {
  const { organizationId, profileUserId } = props.branding ?? {};
  return organizationId && profileUserId ? (
    <ProfileBrand {...props} organizationId={organizationId} userId={profileUserId} />
  ) : (
    <BrandLabel {...props} />
  );
}

function ProfileBrand({ organizationId, userId, ...props }: BrandProps & { organizationId: string; userId: string }) {
  const { data } = useQuery({
    queryKey: ["shell-brand", userId, organizationId],
    queryFn: async ({ signal }) => {
      const api = createUiClient().organizationProfile;
      const result = await api.read(organizationId);
      if (signal.aborted || !result.ok || result.profile?.id !== organizationId) return null;
      const logo = result.logo?.artifact_id ? await api.signedUrl(organizationId).catch(() => null) : null;
      return {
        ...result.profile.default_settings?.branding,
        organizationId,
        orgName: result.profile.name,
        logoUrl: logo?.ok ? resolveTrustedExternalDataUrl(logo.signed_url) : null,
      };
    },
    retry: false,
    gcTime: 0,
    refetchOnWindowFocus: false,
  });
  return <BrandLabel {...props} branding={data ? resolveTenantBranding(data, props.branding) : props.branding} />;
}

function rgbChannels(hex: string) {
  return [1, 3, 5].map((offset) => Number.parseInt(hex.slice(offset, offset + 2), 16)).join(" ");
}

function BrandLabel({ appName, branding, compact }: BrandProps) {
  const name = branding?.organizationId && branding.orgName !== appName ? branding.orgName : null;
  // Keep brand pairs together. Overriding page-wide accent would also recolor
  // focus rings and text against surfaces the tenant has no control over.
  const style = branding
    ? ({
        "--ui-action": rgbChannels(branding.primaryColor),
        "--ui-action-ink": rgbChannels(branding.primaryInk),
        "--ui-accent": rgbChannels(branding.accentColor),
        "--ui-accent-ink": rgbChannels(branding.accentInk),
      } as React.CSSProperties)
    : undefined;
  return (
    <span className="flex min-w-0 items-center gap-2" style={style}>
      <BrandLogo key={branding?.organizationId} logoUrl={branding?.logoUrl} />
      <bdi className={cn("truncate", (name || compact) && "max-lg:hidden")}>{appName}</bdi>
      {name ? (
        <bdi
          className="truncate rounded-md bg-ui-accent px-2 py-1 text-xs font-medium text-ui-accent-ink"
          data-evidence-mask="context-identity"
          title={name}
        >
          {name}
        </bdi>
      ) : null}
    </span>
  );
}

function BrandLogo({ logoUrl }: { logoUrl?: string | null }) {
  const [failed, setFailed] = React.useState<string | null>(null);
  if (!logoUrl || logoUrl === failed) return <BrandMark />;
  return (
    <img
      src={logoUrl}
      alt=""
      width={24}
      height={24}
      referrerPolicy="no-referrer"
      className="shrink-0 rounded-md object-contain"
      onError={() => setFailed(logoUrl)}
    />
  );
}
