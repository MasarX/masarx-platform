import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { CAP } from '@/lib/capabilities';
import { Button } from '@/components/Button';
import { Drawer } from '@/components/Drawer';
import { KvGrid } from '@/components/KvGrid';
import { StateView } from '@/components/StateView';
import { fill, useI18n } from '@/lib/i18n';
import { useIdentity } from '@/lib/identity';
import { prettyOperatorJson, redactSensitiveText } from '@/lib/operator-redaction';
import { isReadDenied } from '@/lib/requests-jobs-queries';
import { catalogLabel } from '@/lib/decision-labels';
import type { EventRow } from '@/lib/data-source/background-work';
import {
  deliveryKey,
  deliveryRef,
  readClientDeliveryDetail,
  readClientDeliveryReplayJob,
  type DeliveryRef,
} from '@/lib/data-source/client-delivery';

const K = 'backgroundWork.inspector';

function origin(value?: string | null) {
  if (!value) return null;
  try {
    const url = new URL(value);
    return ['https:', 'http:'].includes(url.protocol) ? url.origin : null;
  } catch {
    return null;
  }
}

export function ClientDeliveryInspector({
  row,
  scopeKey,
  onReplay,
}: {
  row: EventRow;
  scopeKey: string;
  onReplay?: () => void;
}) {
  const { t, fmtDateTime, fmtNumber } = useI18n();
  const identity = useIdentity();
  const [open, setOpen] = useState(false);
  const ref = deliveryRef(row);
  const {
    data: detail,
    error,
    refetch,
    isFetching,
  } = useQuery({
    queryKey: ['client-delivery', scopeKey, ref],
    enabled: open,
    queryFn: () =>
      readClientDeliveryDetail(
        ref,
        identity.isPlatformUser() ? undefined : identity.currentTenantId(),
        identity.currentScopeType() === 'client' ? identity.currentScopeId() : identity.scope.client?.id,
      ),
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
  });
  const pending = !detail || isFetching;
  const retryable =
    detail &&
    (ref.direction === 'inbound'
      ? ['failed', 'dead_letter'].includes(detail.status)
      : detail.status === 'permanently_failed' ||
        (detail.status === 'failed' &&
          detail.retry_count != null &&
          detail.max_retries != null &&
          detail.retry_count >= detail.max_retries));
  const field = (key: string, value: unknown) => ({
    key,
    label: t(K + '.' + key),
    value: value == null ? '—' : <bdi>{redactSensitiveText(String(value))}</bdi>,
  });
  return (
    <>
      <Button
        label={t(K + '.open')}
        kind="ghost"
        capability={CAP.WEBHOOKS_READ}
        onClick={() => setOpen(true)}
      />
      <Drawer
        open={open}
        title={t(K + '.title')}
        onClose={() => setOpen(false)}
        footer={
          onReplay && retryable && !pending && !error ? (
            <Button
              label={t(K + '.replay')}
              kind="primary"
              capability={CAP.WEBHOOKS_WRITE}
              onClick={onReplay}
            />
          ) : null
        }
      >
        {error ? (
          isReadDenied(error) ? (
            <StateView kind="denied" capability={CAP.WEBHOOKS_READ} />
          ) : (
            <StateView kind="error" title={t(K + '.unavailable')} onRetry={() => void refetch()} />
          )
        ) : pending ? (
          <StateView kind="loading" title={t(K + '.loading')} />
        ) : (
          <>
            <KvGrid
              rows={[
                field('status', detail.status),
                field('method', detail.request_method),
                field('url', origin(detail.request_url)),
                field('response', detail.response_status == null ? null : fmtNumber(detail.response_status)),
                field(
                  'retry',
                  [detail.retry_count, detail.max_retries]
                    .map((n) => (n == null ? '—' : fmtNumber(n)))
                    .join('/'),
                ),
                field('schedule', detail.scheduled_at && fmtDateTime(detail.scheduled_at)),
                field('lease', detail.lease_expires_at && fmtDateTime(detail.lease_expires_at)),
                field('dlq', detail.dlq_reason),
                field('correlation', detail.correlation_id),
              ]}
            />
            {Object.entries({
              headers: detail.request_headers,
              body: detail.request_body,
              responseHeaders: detail.response_headers,
              responseBody: detail.response_body,
              timeline: detail.attempt_timeline,
            }).map(([key, value]) =>
              value == null ? null : (
                <details key={key} open={key === 'timeline'}>
                  <summary>{t(K + '.' + key)}</summary>
                  <pre className="wf-code-block" tabIndex={0} aria-label={t(K + '.' + key)}>
                    <bdi>{prettyOperatorJson(value)}</bdi>
                  </pre>
                </details>
              ),
            )}
          </>
        )}
      </Drawer>
    </>
  );
}

// The worker claims up to 25 rows each minute. Allow five minutes for a full batch,
// then let the operator check again without resubmitting or polling indefinitely.
const READ_LIMIT = 31;

export function ReplayProgress({
  jobId,
  scopeKey,
  items,
  onDone,
}: {
  jobId: string;
  scopeKey: string;
  items: DeliveryRef[];
  onDone: () => void;
}) {
  const { t, fmtNumber } = useI18n();
  const client = useQueryClient();
  const query = useQuery({
    queryKey: ['delivery-replay', scopeKey, jobId],
    queryFn: async ({ signal, queryKey }) => {
      const job = await readClientDeliveryReplayJob(jobId, items);
      const done = job.status !== 'queued' && job.status !== 'running';
      if (done && !signal.aborted) {
        await client.invalidateQueries({ queryKey: ['background_work', 'events'] });
      }
      const reads = (client.getQueryState(queryKey)?.dataUpdateCount ?? 0) + 1;
      return { job, done, paused: !done && reads >= READ_LIMIT };
    },
    retry: false,
    gcTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    refetchInterval: ({ state }) => (state.error || state.data?.done || state.data?.paused ? false : 10_000),
  });
  const result = query.isError ? null : query.data;
  return (
    <section aria-label={t(K + '.job')}>
      <div className="view-bar">
        <strong>{t(K + '.job')}</strong> <bdi style={{ overflowWrap: 'anywhere' }}>{jobId}</bdi>
        {result?.done ? (
          <Button label={t(K + '.dismiss')} onClick={onDone} />
        ) : (
          <Button
            label={t(K + '.refresh')}
            disabled={query.isFetching}
            onClick={() => void query.refetch({ cancelRefetch: false })}
          />
        )}
        {query.isError || result?.paused ? (
          <Button label={t(K + '.stop')} kind="ghost" onClick={onDone} />
        ) : null}
      </div>
      {query.isError ? (
        <p role="alert">{t(isReadDenied(query.error) ? 'backgroundWork.events.denied' : K + '.jobFailed')}</p>
      ) : (
        <div role="status">
          {t(K + '.' + (result?.job.status ?? 'queued'))}
          {result ? (
            <>
              {' '}
              ·{' '}
              {fill(t(K + '.progress'), {
                done: fmtNumber(result.job.processed_items),
                total: fmtNumber(result.job.total_items),
              })}
            </>
          ) : null}
          {result?.paused ? <span> · {t(K + '.paused')}</span> : null}
        </div>
      )}
      {result ? (
        <details open={result.done}>
          <summary>{t(K + '.results')}</summary>
          <ul>
            {result.job.items.map((item) => (
              <li key={deliveryKey(item)} style={{ overflowWrap: 'anywhere' }}>
                {t(
                  item.direction === 'outbound'
                    ? 'backgroundWork.events.sent'
                    : 'backgroundWork.events.received',
                )}{' '}
                <bdi>{item.delivery_id}</bdi>
                {' · '}
                {t(K + '.' + (item.outcome ?? (result.done ? 'unprocessed' : 'pending')))}{' '}
                {catalogLabel(t, 'backgroundWork.refusal', item.outcome_code)}
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </section>
  );
}
