// tracking-map-data.ts: reads for the tracking map and the join that puts a
// shipment on it.
//
// A shipment points at its address (`shipments.destination_address_id`) and a
// geocode belongs to an address (`geocodes.address_id`), so that is the join.
// `buildRouteStopGeoPoints` owns the choice between several geocodes of one
// address (valid, primary, confidence, newest); the dispatch map uses it too.
import { useEffect, useMemo, useRef, useState } from 'react';
import { useQueries, type UseQueryResult } from '@tanstack/react-query';
import * as api from '@/lib/api';
import { qk, useResourceList } from '@/lib/queries';
import type { ListResult } from '@/types/domain';
import {
  buildRouteStopGeoPoints,
  type RouteStopMapGeocode,
  type RouteStopMapShipment,
} from '@/components/RouteStopMap';
import { statusGroupOf, type StatusGroup } from './tracking-map-status';

/** The server caps one read at 200 rows by default (`ui_pagination.max_page_size`). */
export const TRACKING_PAGE_SIZE = 200;
const NEWEST_FIRST = { key: 'created_at', dir: 'desc' } as const;

export interface TrackingShipmentRow extends RouteStopMapShipment, Record<string, unknown> {
  id: string;
  tracking_number: string;
  status?: string | null;
  service_type?: string | null;
  promised_delivery_date?: string | null;
  destination_city?: string | null;
}

// v_shipment_directory carries the joined names; `destination_district` is only
// sent by some environments, so it stays optional.
export interface TrackingDirectoryRow extends Record<string, unknown> {
  id: string;
  destination_city?: string | null;
  destination_district?: string | null;
  recipient_label?: string | null;
}

export interface TrackingGeocodeRow extends RouteStopMapGeocode, Record<string, unknown> {
  id: string;
}

export interface TrackedShipment {
  id: string;
  row: TrackingShipmentRow;
  tracking: string;
  group: StatusGroup;
  recipient: string | null;
  city: string | null;
  district: string | null;
  /** Null when no usable geocode exists for the shipment's address. */
  location: { lat: number; lng: number } | null;
}

/** Coalesce a burst of live query snapshots into one paint-frame update. */
export function useLatestFrameValue<T>(value: T, applyImmediately?: (previous: T, next: T) => boolean): T {
  const [latest, setLatest] = useState(value);
  const pending = useRef<number | ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (Object.is(value, latest)) return undefined;
    if (applyImmediately?.(latest, value)) {
      setLatest(value);
      return undefined;
    }
    if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
      pending.current = window.requestAnimationFrame(() => {
        pending.current = null;
        setLatest(value);
      });
    } else {
      pending.current = setTimeout(() => {
        pending.current = null;
        setLatest(value);
      }, 16);
    }
    return () => {
      if (
        pending.current != null &&
        typeof window !== 'undefined' &&
        typeof window.cancelAnimationFrame === 'function'
      ) {
        window.cancelAnimationFrame(pending.current as number);
      } else if (pending.current != null) {
        clearTimeout(pending.current as ReturnType<typeof setTimeout>);
      }
      pending.current = null;
    };
  }, [applyImmediately, latest, value]);

  return latest;
}

export function mapNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

export function resolveTrackingGeocodeCoordinates(
  row: Record<string, unknown>,
): { lat: number; lng: number } | null {
  const lat = mapNumber(row.latitude ?? row.lat);
  const lng = mapNumber(row.longitude ?? row.lng);
  if (lat == null || lng == null || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
    return null;
  }
  return { lat, lng };
}

function addressIdOf(shipment: RouteStopMapShipment): string | null {
  return shipment.destination_address_id ?? shipment.address_id ?? shipment.recipient_address_id ?? null;
}

export function joinTrackedShipments(
  shipments: TrackingShipmentRow[],
  directory: TrackingDirectoryRow[],
  geocodes: TrackingGeocodeRow[],
): TrackedShipment[] {
  const directoryById = new Map(directory.map((row) => [row.id, row]));
  const usable = geocodes.filter((row) => resolveTrackingGeocodeCoordinates(row) != null);
  const locationById = new Map(
    buildRouteStopGeoPoints(
      shipments.map(({ id }) => ({ id, shipment_id: id })),
      shipments,
      usable,
    ).map(({ id, lat, lng }) => [id, { lat, lng }]),
  );
  return shipments.map((row) => {
    const names = directoryById.get(row.id);
    return {
      id: row.id,
      row,
      tracking: row.tracking_number,
      group: statusGroupOf(row.status),
      recipient: names?.recipient_label ?? null,
      city: names?.destination_city ?? row.destination_city ?? null,
      district: names?.destination_district ?? null,
      location: locationById.get(row.id) ?? null,
    };
  });
}

/** Rows of several reads as one array, which stays the same array until a read brings new data. */
function useQueryRows<T>(queries: Array<UseQueryResult<ListResult<T>>>): T[] {
  const [seen, setSeen] = useState<{ data: Array<ListResult<T> | undefined>; rows: T[] }>({
    data: [],
    rows: [],
  });
  const data = queries.map((query) => query.data);
  if (data.length === seen.data.length && data.every((page, index) => page === seen.data[index]))
    return seen.rows;
  const rows = data.flatMap((page) => page?.rows ?? []);
  setSeen({ data, rows });
  return rows;
}

/**
 * Loads shipments a page at a time, newest first. The tenant's best geocodes
 * come in one read; when the tenant has more than fit, the addresses still
 * missing are asked for by id, so a shipment is only called unlocated after
 * its own address was looked up.
 */
export function useTrackedShipments(tenantId: string | null, enabled: boolean) {
  const [pageCount, setPageCount] = useState(1);
  const scope = useMemo(() => (tenantId ? { filter: { organization_id: tenantId } } : {}), [tenantId]);
  const pages = Array.from({ length: pageCount }, (_, page) => ({
    ...scope,
    sort: NEWEST_FIRST,
    page,
    page_size: TRACKING_PAGE_SIZE,
  }));

  const shipmentQueries = useQueries({
    queries: pages.map((opts) => ({
      queryKey: qk.list('shipments', opts),
      queryFn: () => api.ui_list_resource_v1<TrackingShipmentRow>('shipments', opts),
      enabled,
    })),
  });
  const directoryQueries = useQueries({
    queries: pages.map((opts) => ({
      queryKey: qk.list('shipment_directory', opts),
      queryFn: () => api.ui_list_resource_v1<TrackingDirectoryRow>('shipment_directory', opts),
      enabled,
    })),
  });
  const geocodesQuery = useResourceList<TrackingGeocodeRow>(
    'geocodes',
    { ...scope, page_size: TRACKING_PAGE_SIZE },
    { enabled },
  );

  const geocodes = geocodesQuery.data?.rows ?? [];
  const geocodesComplete = !geocodesQuery.data || geocodesQuery.data.total <= geocodes.length;
  const knownAddresses = new Set(geocodes.map((row) => row.address_id));
  const missingByPage = geocodesComplete
    ? []
    : shipmentQueries
        .map((query) =>
          Array.from(
            new Set(
              (query.data?.rows ?? [])
                .map(addressIdOf)
                .filter((id): id is string => !!id && !knownAddresses.has(id)),
            ),
          ).sort(),
        )
        .filter((ids) => ids.length > 0);
  const missingQueries = useQueries({
    queries: missingByPage.map((address_id) => {
      const opts = { filter: { ...scope.filter, address_id }, page_size: TRACKING_PAGE_SIZE };
      return {
        queryKey: qk.completeList('geocodes', opts),
        queryFn: () => api.ui_list_resource_complete<TrackingGeocodeRow>('geocodes', opts),
        enabled,
      };
    }),
  });

  const shipmentRows = useQueryRows(shipmentQueries);
  const directoryRows = useQueryRows(directoryQueries);
  const geocodeRows = useQueryRows([geocodesQuery, ...missingQueries]);
  const items = useMemo(() => {
    // A row can move between pages while they load; keep the first copy.
    const unique = Array.from(new Map(shipmentRows.map((row) => [row.id, row])).values());
    return joinTrackedShipments(unique, directoryRows, geocodeRows);
  }, [shipmentRows, directoryRows, geocodeRows]);

  const total = Math.max(shipmentQueries[0]?.data?.total ?? 0, items.length);
  const required = [...shipmentQueries, geocodesQuery, ...missingQueries];
  return {
    items,
    total,
    hasMore: items.length < total,
    loadMore: () => setPageCount((count) => count + 1),
    isLoading: shipmentQueries[0]?.isLoading === true || geocodesQuery.isLoading,
    isLoadingMore: shipmentQueries.slice(1).some((query) => query.isLoading),
    // Locations are still being looked up, so "no location" cannot be claimed yet.
    isLocating: missingQueries.some((query) => query.isLoading),
    isError: required.some((query) => query.isError && !query.data),
    retry: () =>
      required.forEach((query) => {
        if (query.isError) void query.refetch();
      }),
    dataUpdatedAt: shipmentQueries[0]?.dataUpdatedAt ?? 0,
  };
}
