// The organization settings page's reads. They live with the page, so no other screen loads them.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import * as api from '@/lib/api';
import { qk } from '@/lib/queries';

/** Settings the user's own organization may set, with the platform default next to its own value. */
export function useOrganizationSettings(categories: string[], enabled = true) {
  return useQuery<api.OrganizationSettingRow[]>({
    queryKey: qk.organizationSettings(categories),
    queryFn: () => api.readOrganizationSettings(categories),
    enabled,
  });
}

export function useResetOrganizationSetting() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: { category: string; reason?: string }) =>
      api.resetOrganizationSetting(args.category, args.reason),
    onSuccess: (_data, vars) =>
      Promise.all([
        qc.invalidateQueries({ queryKey: qk.organizationSettings() }),
        qc.invalidateQueries({ queryKey: qk.resolveSettingsCategory(vars.category) }),
      ]),
  });
}

/** Reading the profile needs `organizations.write`, like saving it. */
export function useOrganizationProfile(organizationId: string, enabled = true) {
  return useQuery<api.OrganizationProfile>({
    queryKey: qk.organizationProfile(organizationId),
    queryFn: () => api.ui_read_organization_profile_v1(organizationId),
    enabled: enabled && Boolean(organizationId),
  });
}

export function useOrganizationLogoUrl(organizationId: string, artifactId: string | undefined) {
  return useQuery<string>({
    queryKey: qk.organizationLogoUrl(organizationId, artifactId ?? ''),
    queryFn: () => api.ui_get_organization_logo_url_v1(organizationId),
    enabled: Boolean(artifactId),
    // The link stops working after a minute, so a later visit asks for a new one.
    gcTime: 0,
  });
}
