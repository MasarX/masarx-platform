import { useQuery } from '@tanstack/react-query';
import { useIdentity } from './identity';
import { ui_active_announcements_v1 } from './api';

export function useActiveAnnouncements(product: string) {
  const { user, currentTenantId, isAuthenticated, isAuthLoading, supportSession } = useIdentity();
  return useQuery({
    queryKey: [
      'active-announcements',
      product,
      user.id,
      currentTenantId(),
      user.access_scope_type,
      user.access_scope_id,
      user.role,
      supportSession?.id,
    ],
    queryFn: () => ui_active_announcements_v1(product),
    enabled: isAuthenticated && !isAuthLoading,
    staleTime: 30_000,
    refetchInterval: 60_000,
  });
}
