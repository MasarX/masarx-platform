import { useState } from 'react';
import { CAP } from '@/lib/capabilities';
import { Button } from '@/components/Button';
import { Drawer } from '@/components/Drawer';
import { KvGrid } from '@/components/KvGrid';
import { StateView } from '@/components/StateView';
import { useI18n } from '@/lib/i18n';
import {
  enqueueClientDeliveryReplay,
  readClientDeliveryDetail,
  type ClientDeliveryDirection,
  type ClientDeliveryDetail,
} from '@/lib/data-source/client-delivery';

const shown = (value: unknown) =>
  value == null || value === '' ? '—' : typeof value === 'string' ? value : JSON.stringify(value);

export function ClientDeliveryInspector({
  deliveryId,
  direction,
}: {
  deliveryId: string;
  direction: ClientDeliveryDirection;
}) {
  const { t, fmtDateTime } = useI18n();
  const [detail, setDetail] = useState<ClientDeliveryDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [replaying, setReplaying] = useState(false);
  const [jobId, setJobId] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const load = async () => {
    setOpen(true);
    setDetail(null);
    setError(null);
    try {
      setDetail(await readClientDeliveryDetail(deliveryId, direction));
    } catch {
      setError(t('backgroundWork.inspector.unavailable'));
    }
  };
  const replay = async () => {
    setReplaying(true);
    setJobId(null);
    setError(null);
    try {
      const result = await enqueueClientDeliveryReplay(
        [{ delivery_id: deliveryId, direction }],
        crypto.randomUUID(),
      );
      setJobId(result.job_id);
    } catch {
      setError(t('backgroundWork.inspector.replayFailed'));
    } finally {
      setReplaying(false);
    }
  };
  return (
    <>
      <Button label={t('backgroundWork.inspector.open')} kind="ghost" onClick={load} />
      <Drawer open={open} title={t('backgroundWork.inspector.title')} onClose={() => setOpen(false)}>
        {error ? (
          <StateView kind="error" title={error} />
        ) : detail ? (
          <>
            <KvGrid
              rows={[
                { key: 'status', label: t('backgroundWork.inspector.status'), value: shown(detail.status) },
                {
                  key: 'method',
                  label: t('backgroundWork.inspector.method'),
                  value: shown(detail.request_method),
                },
                {
                  key: 'url',
                  label: t('backgroundWork.inspector.url'),
                  value: <bdi dir="ltr">{shown(detail.request_url)}</bdi>,
                },
                {
                  key: 'response',
                  label: t('backgroundWork.inspector.response'),
                  value: shown(detail.response_status),
                },
                {
                  key: 'retry',
                  label: t('backgroundWork.inspector.retry'),
                  value: `${detail.retry_count ?? 0}/${detail.max_retries ?? '—'}`,
                },
                {
                  key: 'schedule',
                  label: t('backgroundWork.inspector.schedule'),
                  value: detail.scheduled_at ? fmtDateTime(detail.scheduled_at) : '—',
                },
                { key: 'dlq', label: t('backgroundWork.inspector.dlq'), value: shown(detail.dlq_reason) },
                {
                  key: 'correlation',
                  label: t('backgroundWork.inspector.correlation'),
                  value: shown(detail.correlation_id),
                },
                {
                  key: 'headers',
                  label: t('backgroundWork.inspector.headers'),
                  value: <pre>{shown(detail.request_headers)}</pre>,
                },
                {
                  key: 'body',
                  label: t('backgroundWork.inspector.body'),
                  value: <pre>{shown(detail.request_body)}</pre>,
                },
                {
                  key: 'timeline',
                  label: t('backgroundWork.inspector.timeline'),
                  value: <pre>{shown(detail.attempt_timeline)}</pre>,
                },
              ]}
            />
            <Button
              label={
                replaying ? t('backgroundWork.inspector.replaying') : t('backgroundWork.inspector.replay')
              }
              kind="primary"
              capability={CAP.WEBHOOKS_WRITE}
              disabled={replaying}
              onClick={replay}
            />
            {jobId ? (
              <p role="status">{t('backgroundWork.inspector.jobQueued').replace('{id}', jobId)}</p>
            ) : null}
          </>
        ) : (
          <StateView kind="loading" title={t('backgroundWork.inspector.loading')} />
        )}
      </Drawer>
    </>
  );
}
