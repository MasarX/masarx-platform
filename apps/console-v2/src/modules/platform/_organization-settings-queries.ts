// The organization settings page's reads and profile save. They live with the page, so no other screen loads them.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import * as api from '@/lib/api';
import * as hierarchy from '@/lib/data-source/settings-hierarchy';
import { qk, refreshCompleteListQueries, refreshListQueries } from '@/lib/queries';

/** Settings the user's own organization may set, with the platform default next to its own value. */
export function useOrganizationSettings(categories: string[], organizationId: string) {
  return useQuery<api.OrganizationSettingRow[]>({
    queryKey: [...qk.organizationSettings(categories), organizationId],
    queryFn: () => api.readOrganizationSettings(categories),
  });
}

export function useOrganizationSettingsHierarchy(categories: string[], organizationId: string) {
  return useQuery({
    queryKey: [...qk.organizationSettings(categories), 'hierarchy', organizationId],
    queryFn: () => hierarchy.readOrganizationSettingsHierarchy(categories),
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

export function useEffectiveSettingChange(category: string, current?: hierarchy.EffectiveSettingHierarchy) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: Parameters<typeof hierarchy.changeEffectiveSetting>[2]) => {
      if (!current) throw new Error('Missing settings version');
      return hierarchy.changeEffectiveSetting(category, current, args);
    },
    onSettled: () => qc.invalidateQueries({ queryKey: qk.organizationSettings() }),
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

export function useUpdateOrganizationProfile() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: api.OrganizationProfileUpdateArgs) => api.ui_update_organization_profile_v1(args),
    onSuccess: async (data, vars) => {
      qc.setQueryData(qk.organizationProfile(vars.organization_id), data);
      await Promise.all([
        refreshListQueries(qc, ['organizations']),
        refreshCompleteListQueries(qc, ['organizations']),
        qc.invalidateQueries({ queryKey: ['resources_by_ids', 'organizations'], refetchType: 'active' }),
        qc.invalidateQueries({
          queryKey: qk.resource('organizations', vars.organization_id),
          refetchType: 'active',
        }),
        qc.invalidateQueries({ queryKey: ['settings_resolution'], refetchType: 'active' }),
        qc.invalidateQueries({ queryKey: ['onboarding_readiness'], refetchType: 'active' }),
      ]);
      await Promise.all([
        qc.refetchQueries({ queryKey: ['resources_by_ids', 'organizations'], type: 'active' }),
        qc.refetchQueries({ queryKey: qk.resource('organizations', vars.organization_id), type: 'active' }),
        qc.refetchQueries({ queryKey: ['settings_resolution'], type: 'active' }),
        qc.refetchQueries({ queryKey: ['onboarding_readiness'], type: 'active' }),
      ]);
    },
  });
}
