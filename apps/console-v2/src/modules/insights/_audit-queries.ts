// _audit-queries.ts: the audit trail's reads. They live with the page, so no other screen loads the paging code.
import { keepPreviousData, useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { auditEventOptions, listAuditEvents, type AuditCursor, type AuditEventFilters } from '@/lib/api';

/** 100 entries a page. */
export function useAuditEvents(filters: AuditEventFilters, organizationId: string | null) {
  return useInfiniteQuery({
    queryKey: ['audit_events', organizationId, filters],
    queryFn: ({ pageParam }) => listAuditEvents(filters, pageParam, organizationId),
    initialPageParam: null as AuditCursor | null,
    getNextPageParam: (page) => page.next_cursor,
    placeholderData: keepPreviousData,
    retry: false,
  });
}

export function useAuditEventOptions(organizationId: string | null) {
  return useQuery({
    queryKey: ['audit_event_options', organizationId],
    queryFn: () => auditEventOptions(organizationId),
    retry: false,
  });
}
