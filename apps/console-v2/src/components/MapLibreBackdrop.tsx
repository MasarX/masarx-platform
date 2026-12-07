import { useEffect, useMemo, useRef, useState } from 'react';
import type { Map as MapLibreMap, StyleSpecification } from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
import {
  OPEN_MAP_ATTRIBUTION_LABEL,
  evaluateOpenMapTilePolicy,
  getOpenMapOperatorMessage,
  getOpenMapPolicyReasonMessage,
  isValidOpenMapBounds,
  normalizeOpenMapTilePolicy,
  type OpenMapTilePolicyDetail,
} from '@masarx/config/open-map-policy';
import {
  OpenStreetMapTileLayer,
  normalizeOpenStreetMapAttributionLabel,
  type MapBounds,
} from './OpenStreetMapTileLayer';
import { useT } from '@/lib/i18n';

interface MapLibreBackdropProps {
  bounds: MapBounds;
  width: number;
  height: number;
  tileUrlTemplate?: string | null;
  allowedTileHosts?: string[] | null;
  usageTier?: string | null;
  cacheRequired?: boolean | null;
  sameOriginProxyAllowed?: boolean | null;
  attributionLabel?: string | null;
  attributionUrl?: string | null;
  fallbackWashClassName?: string;
  fallbackGridClassName?: string;
  className?: string;
}

interface OpenMapPolicyValidation {
  ok: boolean;
  reason?: string;
  detail?: OpenMapTilePolicyDetail;
  tileUrlTemplate?: string;
}

const OPERATOR_MESSAGE_KEY_BY_DETAIL: Record<OpenMapTilePolicyDetail, string> = {
  proprietary_provider: 'componentsRemaining.mapBackdrop.operatorMessage.proprietaryProvider',
  missing_attribution_label: 'componentsRemaining.mapBackdrop.operatorMessage.attributionRequired',
  invalid_attribution_url: 'componentsRemaining.mapBackdrop.operatorMessage.attributionRequired',
  insecure_scheme: 'componentsRemaining.mapBackdrop.operatorMessage.secureTileSource',
  same_origin_proxy_unapproved: 'componentsRemaining.mapBackdrop.operatorMessage.secureTileSource',
  direct_public_osm_unapproved: 'componentsRemaining.mapBackdrop.operatorMessage.secureTileSource',
  cache_required_unapproved: 'componentsRemaining.mapBackdrop.operatorMessage.secureTileSource',
  missing_template: 'componentsRemaining.mapBackdrop.operatorMessage.validTileSource',
  missing_tokens: 'componentsRemaining.mapBackdrop.operatorMessage.validTileSource',
  invalid_url: 'componentsRemaining.mapBackdrop.operatorMessage.validTileSource',
  missing_allowed_hosts: 'componentsRemaining.mapBackdrop.operatorMessage.checkMapSetup',
  host_not_allowed: 'componentsRemaining.mapBackdrop.operatorMessage.checkMapSetup',
};

function browserCanRunMapLibre(): boolean {
  if (typeof window === 'undefined') return false;
  if (typeof navigator !== 'undefined' && navigator.userAgent.toLowerCase().includes('jsdom')) {
    return false;
  }
  return true;
}

export function validateOpenMapTilePolicy({
  tileUrlTemplate,
  allowedTileHosts,
  usageTier,
  cacheRequired,
  sameOriginProxyAllowed,
  attributionLabel,
  attributionUrl,
}: {
  tileUrlTemplate?: string | null;
  allowedTileHosts?: string[] | null;
  usageTier?: string | null;
  cacheRequired?: boolean | null;
  sameOriginProxyAllowed?: boolean | null;
  attributionLabel?: string | null;
  attributionUrl?: string | null;
}): OpenMapPolicyValidation {
  const normalized = normalizeOpenMapTilePolicy({
    tileUrlTemplate,
    allowedTileHosts,
    usageTier,
    cacheRequired,
    sameOriginProxyAllowed,
    attributionLabel,
    attributionUrl,
  });
  const evaluated = evaluateOpenMapTilePolicy(normalized);
  if (!evaluated.ok) {
    return {
      ok: false,
      detail: evaluated.detail,
      reason: getOpenMapPolicyReasonMessage(evaluated.detail),
    };
  }
  return { ok: true, tileUrlTemplate: evaluated.tileUrlTemplate };
}

export function buildOpenMapRasterStyle(
  tileUrlTemplate: string,
  attributionLabel: string | null | undefined,
  bounds: MapBounds,
): StyleSpecification {
  const sourceBounds: [number, number, number, number] = [
    bounds.minLng,
    bounds.minLat,
    bounds.maxLng,
    bounds.maxLat,
  ];
  return {
    version: 8,
    sources: {
      osm: {
        type: 'raster',
        tiles: [tileUrlTemplate],
        tileSize: 256,
        attribution: attributionLabel ?? OPEN_MAP_ATTRIBUTION_LABEL,
        bounds: sourceBounds,
      },
    },
    layers: [
      {
        id: 'osm-raster',
        type: 'raster',
        source: 'osm',
      },
    ],
  };
}

export function MapLibreBackdrop({
  bounds,
  width,
  height,
  tileUrlTemplate,
  allowedTileHosts,
  usageTier,
  cacheRequired,
  sameOriginProxyAllowed,
  attributionLabel,
  attributionUrl,
  fallbackWashClassName,
  fallbackGridClassName,
  className,
}: MapLibreBackdropProps) {
  const t = useT();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<MapLibreMap | null>(null);
  const [ready, setReady] = useState(false);
  const policy = useMemo(
    () =>
      validateOpenMapTilePolicy({
        tileUrlTemplate,
        allowedTileHosts,
        usageTier,
        cacheRequired,
        sameOriginProxyAllowed,
        attributionLabel,
        attributionUrl,
      }),
    [allowedTileHosts, attributionLabel, attributionUrl, cacheRequired, sameOriginProxyAllowed, tileUrlTemplate, usageTier],
  );
  const validBounds = isValidOpenMapBounds(bounds);
  const canUseMapLibre = Boolean(policy.ok && validBounds && browserCanRunMapLibre());
  const safeAttributionLabel = normalizeOpenStreetMapAttributionLabel(attributionLabel);
  const styleSpec = useMemo(
    () => (policy.tileUrlTemplate ? buildOpenMapRasterStyle(policy.tileUrlTemplate, safeAttributionLabel, bounds) : null),
    [bounds, policy.tileUrlTemplate, safeAttributionLabel],
  );

  useEffect(() => {
    if (!canUseMapLibre || !containerRef.current || !styleSpec) {
      setReady(false);
      return undefined;
    }
    let cancelled = false;
    let map: MapLibreMap | null = null;

    void Promise.all([
      import('maplibre-gl').then(({ Map, setWorkerUrl }) => ({ Map, setWorkerUrl })),
      import('maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url'),
    ])
      .then(([{ Map: MapCtor, setWorkerUrl }, { default: workerUrl }]) => {
        if (cancelled || !containerRef.current) return;
        setWorkerUrl(workerUrl);
        map = new MapCtor({
          container: containerRef.current,
          style: styleSpec,
          interactive: false,
          attributionControl: false,
          renderWorldCopies: false,
          fadeDuration: 0,
        });
        mapRef.current = map;
        map.fitBounds(
          [
            [bounds.minLng, bounds.minLat],
            [bounds.maxLng, bounds.maxLat],
          ],
          { animate: false, padding: 0 },
        );
        map.once('load', () => {
          if (!cancelled) setReady(true);
        });
        map.on('error', () => {
          if (!cancelled) setReady(false);
        });
      })
      .catch(() => {
        if (!cancelled) setReady(false);
      });

    return () => {
      cancelled = true;
      map?.remove();
      if (mapRef.current === map) mapRef.current = null;
      setReady(false);
    };
  }, [bounds, bounds.maxLat, bounds.maxLng, bounds.minLat, bounds.minLng, canUseMapLibre, styleSpec]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !isValidOpenMapBounds(bounds)) return;
    map.fitBounds(
      [
        [bounds.minLng, bounds.minLat],
        [bounds.maxLng, bounds.maxLat],
      ],
      { animate: false, padding: 0 },
    );
  }, [bounds, bounds.maxLat, bounds.maxLng, bounds.minLat, bounds.minLng]);

  const operatorMessageDetail = policy.ok ? undefined : policy.detail;
  const operatorMessageKey = operatorMessageDetail
    ? OPERATOR_MESSAGE_KEY_BY_DETAIL[operatorMessageDetail]
    : 'componentsRemaining.mapBackdrop.operatorMessage.invalidBounds';
  const operatorMessage = t(operatorMessageKey, getOpenMapOperatorMessage(operatorMessageDetail));

  return (
    <div
      className={['maplibre-backdrop', className].filter(Boolean).join(' ')}
      data-engine="maplibre"
      data-policy-status={policy.ok && validBounds ? 'approved' : 'blocked'}
    >
      {!policy.ok || !validBounds ? (
        <div className="maplibre-backdrop__policy-error" role="status">
          <span className="mono">{t('shell.map.setupNeeded')}</span>
          <small>{operatorMessage}</small>
        </div>
      ) : null}
      <div ref={containerRef} className="maplibre-backdrop__canvas" aria-hidden="true" />
      {policy.ok && validBounds ? (
        <svg
          className="maplibre-backdrop__fallback"
          data-render-state={ready ? 'ready' : 'loading'}
          viewBox={`0 0 ${width} ${height}`}
          preserveAspectRatio="none"
          aria-hidden="true"
        >
          <OpenStreetMapTileLayer
            bounds={bounds}
            width={width}
            height={height}
            tileUrlTemplate={policy.tileUrlTemplate}
            washClassName={fallbackWashClassName}
            fallbackGridClassName={fallbackGridClassName}
          />
        </svg>
      ) : null}
    </div>
  );
}
