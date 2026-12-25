import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { ui_list_resource_v1 } from './api';
import {
  listRequests,
  listTemplateFingerprints,
  REQUEST_PAGE_SIZE,
  type RequestListArgs,
} from './data-source/requests-jobs';

export function useRequests(args: Omit<RequestListArgs, 'page'>, enabled: boolean) {
  return useInfiniteQuery({
    queryKey: ['requests', args],
    queryFn: ({ pageParam }) => listRequests({ ...args, page: pageParam }),
    initialPageParam: 0,
    getNextPageParam: (last, _pages, page) => (last.rows.length < REQUEST_PAGE_SIZE ? undefined : page + 1),
    enabled,
  });
}

export function useTemplateFingerprints(enabled: boolean) {
  return useQuery({
    queryKey: ['workflow_template_fingerprints'],
    queryFn: listTemplateFingerprints,
    enabled,
  });
}

/** The server's refusal, which the live adapter passes on as a message without its code. */
export function isReadDenied(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const { code, message } = error as { code?: string; message?: string };
  return (
    code === '42501' ||
    code === 'capability_denied' ||
    /capability[_ ]denied|missing capability|requires capability|permission denied/i.test(message ?? '')
  );
}

/** Pages of any list resource, newest first. */
export function useResourcePages<T extends { id: string }>(
  resource: string,
  filter: Record<string, unknown>,
  sortKey: string,
  enabled: boolean,
) {
  return useInfiniteQuery({
    queryKey: ['resource_pages', resource, filter, sortKey],
    queryFn: ({ pageParam }) =>
      ui_list_resource_v1<T>(resource, {
        filter,
        sort: { key: sortKey, dir: 'desc' },
        page: pageParam,
        page_size: REQUEST_PAGE_SIZE,
      }),
    initialPageParam: 0,
    getNextPageParam: (last, _pages, page) => (last.rows.length < REQUEST_PAGE_SIZE ? undefined : page + 1),
    enabled,
  });
}

/** Rows of all loaded pages. A row that moved between two page reads is kept once. */
export function pageRows<T extends { id: string }>(pages: Array<{ rows: T[] }> | undefined): T[] {
  return [...new Map((pages ?? []).flatMap((page) => page.rows).map((row) => [row.id, row])).values()];
}
