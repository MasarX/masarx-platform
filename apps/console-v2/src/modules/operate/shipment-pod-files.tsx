// Proof-of-delivery files of a shipment: list, preview and download. Each open asks the server again for access.
import { useEffect, useState } from 'react';
import { Button } from '@/components/Button';
import { Chip } from '@/components/Chip';
import { Modal } from '@/components/Modal';
import { StateView } from '@/components/StateView';
import { fetchShipmentPodAsset, type ShipmentPodAsset } from '@/lib/data-source/shipment-pod-assets';
import { useI18n } from '@/lib/i18n';
import { useShipmentPodAssets } from '@/lib/shipment-tools-queries';
import { isPermissionDeniedError } from './shipment-display';
import './shipment-tools.css';

const KIND_LABEL: Record<string, string> = {
  signature: 'shipmentPodFiles.signature',
  photo: 'shipmentPodFiles.photo',
};

const kindLabel = (asset: ShipmentPodAsset) => KIND_LABEL[asset.asset_kind] ?? 'shipmentPodFiles.file';
const isImage = (asset: ShipmentPodAsset) => String(asset.mime_type ?? '').startsWith('image/');

function saveFile(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  // The browser reads the file after the click returns.
  window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

function DownloadButton({ asset, name }: { asset: ShipmentPodAsset; name: string }) {
  const { t } = useI18n();
  const [state, setState] = useState<'idle' | 'busy' | 'failed'>('idle');
  return (
    <>
      <Button
        label={t(state === 'busy' ? 'shipmentPodFiles.downloading' : 'shipmentPodFiles.download')}
        ariaLabel={state === 'busy' ? undefined : `${t('shipmentPodFiles.download')} ${name}`}
        iconName="download"
        size="sm"
        disabled={state === 'busy'}
        onClick={async () => {
          setState('busy');
          try {
            saveFile(await fetchShipmentPodAsset(asset), name);
            setState('idle');
          } catch {
            setState('failed');
          }
        }}
      />
      {state === 'failed' ? (
        <p role="alert" className="shipment-tools__error">
          {t('shipmentPodFiles.openFailed')}
        </p>
      ) : null}
    </>
  );
}

function PreviewDialog({
  asset,
  name,
  onClose,
}: {
  asset: ShipmentPodAsset;
  name: string;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let closed = false;
    let objectUrl: string | null = null;
    setFailed(false);
    setUrl(null);
    fetchShipmentPodAsset(asset).then(
      (blob) => {
        if (closed) return;
        objectUrl = URL.createObjectURL(blob);
        setUrl(objectUrl);
      },
      () => {
        if (!closed) setFailed(true);
      },
    );
    return () => {
      closed = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [asset, attempt]);

  return (
    <Modal
      open
      title={t(kindLabel(asset))}
      onClose={onClose}
      footer={<DownloadButton asset={asset} name={name} />}
    >
      {failed ? (
        <StateView
          kind="error"
          title={t('shipmentPodFiles.openFailed')}
          onRetry={() => setAttempt((value) => value + 1)}
        />
      ) : url ? (
        <img
          className="shipment-pod-files__image"
          src={url}
          alt={t(kindLabel(asset))}
          onError={() => setFailed(true)}
        />
      ) : (
        <StateView kind="loading" />
      )}
    </Modal>
  );
}

export function ShipmentPodFiles({ shipmentId }: { shipmentId: string }) {
  const { t, fmtDateTime } = useI18n();
  const query = useShipmentPodAssets(shipmentId);
  const [preview, setPreview] = useState<ShipmentPodAsset | null>(null);
  const fileName = (asset: ShipmentPodAsset) => asset.file_name || t(kindLabel(asset));

  return (
    <section
      className="shipment-tools"
      aria-label={t('shipmentPodFiles.title')}
      data-testid="shipment-pod-files"
    >
      <h4 className="eyebrow">{t('shipmentPodFiles.title')}</h4>
      {query.isLoading ? (
        <StateView kind="loading" />
      ) : query.error ? (
        isPermissionDeniedError(query.error) ? (
          <StateView kind="denied" title={t('shipmentPodFiles.denied')} hint="" />
        ) : (
          <StateView
            kind="error"
            title={t('shipmentPodFiles.unavailable')}
            onRetry={() => void query.refetch()}
          />
        )
      ) : !query.data?.length ? (
        <p className="shipment-tools__note">{t('shipmentPodFiles.empty')}</p>
      ) : (
        <ul className="shipment-tools__list">
          {query.data.map((asset) => (
            <li key={asset.artifact_id} className="shipment-tools__row">
              <Chip label={t(kindLabel(asset))} size="xs" />
              <span className="shipment-tools__value">
                <bdi>{fileName(asset)}</bdi>
                {asset.created_at ? <small>{fmtDateTime(asset.created_at)}</small> : null}
              </span>
              <span className="shipment-tools__actions">
                {isImage(asset) ? (
                  <Button
                    label={t('shipmentPodFiles.preview')}
                    ariaLabel={`${t('shipmentPodFiles.preview')} ${fileName(asset)}`}
                    iconName="eye"
                    size="sm"
                    onClick={() => setPreview(asset)}
                  />
                ) : null}
                <DownloadButton asset={asset} name={fileName(asset)} />
              </span>
            </li>
          ))}
        </ul>
      )}
      {preview ? (
        <PreviewDialog asset={preview} name={fileName(preview)} onClose={() => setPreview(null)} />
      ) : null}
    </section>
  );
}
