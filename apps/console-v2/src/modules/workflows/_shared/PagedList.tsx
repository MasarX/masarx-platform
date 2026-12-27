// PagedList.tsx: loading, refused, failed, empty and loaded states around one paged table.
import type { ReactNode } from 'react';
import { Button } from '@/components/Button';
import { StateView } from '@/components/StateView';
import { fill, useI18n } from '@/lib/i18n';
import { isReadDenied, pageRows } from '@/lib/requests-jobs-queries';

interface PagedQuery<T> {
  data?: { pages: Array<{ rows: T[]; total: number }> };
  error: unknown;
  isLoading: boolean;
  isFetchingNextPage: boolean;
  hasNextPage: boolean;
  fetchNextPage: () => unknown;
  refetch: () => unknown;
}

export function PagedList<T extends { id: string }>({
  query,
  capability,
  deniedHint,
  empty,
  children,
}: {
  query: PagedQuery<T>;
  capability: string;
  deniedHint: string;
  empty: ReactNode;
  children: (rows: T[]) => ReactNode;
}) {
  const { t, fmtNumber } = useI18n();
  const rows = pageRows(query.data?.pages);
  if (query.isLoading) return <StateView kind="loading" />;
  // Rows that are already loaded stay on screen when a later page or a refresh fails.
  if (query.error && !rows.length) {
    return isReadDenied(query.error) ? (
      <StateView kind="denied" capability={capability} hint={deniedHint} />
    ) : (
      <StateView kind="error" onRetry={() => void query.refetch()} />
    );
  }
  if (!rows.length) return empty;
  const total = Math.max(rows.length, query.data?.pages.at(-1)?.total ?? 0);
  return (
    <>
      {children(rows)}
      {query.error ? <p role="alert">{t('requestsJobs.list.moreFailed')}</p> : null}
      {query.hasNextPage ? (
        <div className="view-bar">
          <span>
            {fill(t('requestsJobs.list.shown'), { shown: fmtNumber(rows.length), total: fmtNumber(total) })}
          </span>
          <Button
            label={t('requestsJobs.list.more')}
            kind="ghost"
            disabled={query.isFetchingNextPage}
            onClick={() => void query.fetchNextPage()}
          />
        </div>
      ) : null}
    </>
  );
}
