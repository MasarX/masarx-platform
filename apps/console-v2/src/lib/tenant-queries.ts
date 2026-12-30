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

/**
 * Reads the complete authorized directory through bounded cursor pages.
 * Every request keeps the RPC's explicit limit and filters, while the cursor
 * makes continuation stable as the directory grows.
 */
async function fetchAllPlatformTenants(
  options: Omit<tenants.TenantDirectoryQuery, 'cursor'> = {},
): Promise<tenants.TenantDirectoryResult> {
  const rows: tenants.TenantRow[] = [];
  const seenCursors = new Set<string>();
  let cursor: tenants.TenantDirectoryCursor | null = null;
  let generatedAt = new Date().toISOString();
  const limit = options.limit ?? 50;

  for (;;) {
    const page = await tenants.ui_platform_tenants_v1({ ...options, cursor, limit });
    generatedAt = page.generated_at;
    rows.push(...page.tenants);
    if (!page.has_more) {
      return { generated_at: generatedAt, tenants: rows, has_more: false, next_cursor: null };
    }

    if (!page.next_cursor) {
      throw new Error('Tenant directory reported more rows without a continuation cursor');
    }
    const cursorKey = JSON.stringify(page.next_cursor);
    if (seenCursors.has(cursorKey)) {
      throw new Error('Tenant directory returned a repeated continuation cursor');
    }
    seenCursors.add(cursorKey);
    cursor = page.next_cursor;
  }
}

async function refreshTenants(client: QueryClient): Promise<void> {
  await Promise.all([
    client.invalidateQueries({ queryKey: [KEY] }),
    client.invalidateQueries({ queryKey: ['list', 'organizations'] }),
  ]);
}

export function usePlatformTenants(
  optionsOrEnabled: tenants.TenantDirectoryQuery | boolean = {},
  enabled = true,
) {
  const options = typeof optionsOrEnabled === 'boolean' ? {} : optionsOrEnabled;
  const queryEnabled = typeof optionsOrEnabled === 'boolean' ? optionsOrEnabled : enabled;
  return useQuery({
    queryKey: [KEY, 'list', options],
    queryFn: () => fetchAllPlatformTenants(options),
    enabled: queryEnabled,
  });
}

export function usePlatformTenantPages(search: string, enabled: boolean) {
  return useInfiniteQuery({
    queryKey: [KEY, 'directory', search],
    queryFn: ({ pageParam }) => tenants.ui_platform_tenants_v1({ search, cursor: pageParam, limit: 50 }),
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
