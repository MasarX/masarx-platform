// tenant-queries.ts: query hooks for the Tenants and Account pages.
import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
  type QueryClient,
} from '@tanstack/react-query';
import * as tenants from './data-source/tenants';

const KEY = 'tenant_admin';

const PAGE_SIZE = 50;

async function refreshTenants(client: QueryClient): Promise<void> {
  await Promise.all([
    client.invalidateQueries({ queryKey: [KEY] }),
    client.invalidateQueries({ queryKey: ['list', 'organizations'] }),
  ]);
}

export function usePlatformTenants(
  filters: Omit<tenants.TenantDirectoryQuery, 'cursor' | 'limit'>,
  cursor: tenants.TenantDirectoryCursor | null,
  enabled: boolean,
) {
  const page = (after: tenants.TenantDirectoryCursor | null) => ({
    queryKey: [KEY, 'list', filters, after],
    queryFn: () => tenants.ui_platform_tenants_v1({ ...filters, cursor: after, limit: PAGE_SIZE }),
  });
  // Keep the counts on page one subscribed so lifecycle changes refresh them on any page.
  const first = useQuery({ ...page(null), enabled });
  const current = useQuery({ ...page(cursor), enabled: enabled && !!cursor });
  return { query: cursor ? current : first, counts: first.data?.counts };
}

export function usePlatformTenantPages(search: string, enabled: boolean) {
  return useInfiniteQuery({
    queryKey: [KEY, 'directory', search],
    queryFn: ({ pageParam }) =>
      tenants.ui_platform_tenants_v1({ search, cursor: pageParam, limit: PAGE_SIZE }),
    initialPageParam: null as tenants.TenantDirectoryCursor | null,
    getNextPageParam: (lastPage) => lastPage.next_cursor ?? undefined,
    enabled,
  });
}

export function usePlatformTenantDetail(organizationId: string) {
  return useQuery({
    queryKey: [KEY, 'detail', organizationId],
    queryFn: () => tenants.ui_platform_tenant_detail_v1(organizationId),
  });
}

export function useSupportSessions(enabled: boolean) {
  return useQuery({
    queryKey: [KEY, 'sessions'],
    queryFn: () => tenants.ui_support_access_sessions_v1(),
    enabled,
    // Sessions end by themselves, so an open list must not keep showing them as active.
    refetchInterval: 60_000,
  });
}

/** Each organization has its own entry, so entering a support session never shows the previous one. */
export function useTenantAccount(organizationId: string, enabled: boolean) {
  return useQuery({
    queryKey: [KEY, 'account', organizationId],
    queryFn: tenants.ui_tenant_account_v1,
    enabled,
  });
}

export function useTenantLifecycleChange() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (args: tenants.TenantLifecycleArgs) => {
      // The server erases a few seconds at a time, so that no single request runs out of time.
      let result = await tenants.tenant_lifecycle_change_v1(args);
      while (!result.done) {
        // Files come first. They can only be deleted through the Storage API, so that happens here.
        if (result.files?.length) await tenants.deleteTenantFiles(result.files);
        result = await tenants.tenant_lifecycle_change_v1(args);
      }
      return result;
    },
    onSuccess: () => refreshTenants(client),
  });
}

export function useSupportAccessStart() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: tenants.support_access_start_v1,
    onSuccess: () => refreshTenants(client),
  });
}

export function useSupportAccessEnd() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: tenants.support_access_end_v1,
    onSuccess: () => refreshTenants(client),
  });
}
