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
const ERASURE_POLL_MS = 60_000;

function hasPendingErasure(page: tenants.TenantDirectoryResult | undefined) {
  return page?.tenants.some((row) => row.erase_pending === true);
}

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
  const pageKey = (after: tenants.TenantDirectoryCursor | null) => [KEY, 'list', filters, after];
  const readPage = (after: tenants.TenantDirectoryCursor | null) =>
    tenants.ui_platform_tenants_v1({ ...filters, cursor: after, limit: PAGE_SIZE });
  const current = useQuery({
    queryKey: pageKey(cursor),
    enabled: enabled && !!cursor,
    queryFn: async ({ client, queryKey }) => {
      const previous = client.getQueryData<tenants.TenantDirectoryResult>(queryKey);
      const page = await readPage(cursor);
      // Only page one returns counts. Read them after the poll, including when the last pending row leaves.
      if (cursor && hasPendingErasure(previous)) {
        void client.refetchQueries(
          { queryKey: pageKey(null), exact: true, type: 'active' },
          { cancelRefetch: false },
        );
      }
      return page;
    },
    refetchInterval: ({ state }) => (hasPendingErasure(state.data) ? ERASURE_POLL_MS : false),
  });
  // A successful cursor poll already refreshes page one. Keep its own interval if the cursor read fails.
  const pollingCurrent = cursor && !current.isError && hasPendingErasure(current.data);
  const first = useQuery({
    queryKey: pageKey(null),
    queryFn: () => readPage(null),
    enabled,
    refetchInterval: ({ state }) =>
      !pollingCurrent && hasPendingErasure(state.data) ? ERASURE_POLL_MS : false,
  });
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
    refetchInterval: ({ state }) => (state.data?.pages.some(hasPendingErasure) ? ERASURE_POLL_MS : false),
  });
}

export function usePlatformTenantDetail(organizationId: string) {
  return useQuery({
    queryKey: [KEY, 'detail', organizationId],
    queryFn: () => tenants.ui_platform_tenant_detail_v1(organizationId),
    refetchInterval: ({ state }) => (state.data?.tenant.erase_pending === true ? ERASURE_POLL_MS : false),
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
