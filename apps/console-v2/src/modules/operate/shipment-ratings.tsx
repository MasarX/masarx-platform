// Customer ratings on the Shipments list (#2582): the rating chip, the URL-synced "Low ratings"
// view and its data. Ratings come only from the tenant-scoped `feedback_events` read (#408,
// #2563); the server enforces that read's capability and scope columns, and the list shows no
// rating when the caller lacks the capability or the read fails.
import { useMemo } from 'react';
import { Button } from '@/components/Button';
import * as api from '@/lib/api';
import { useCapability } from '@/lib/identity';
import { fill, useI18n } from '@/lib/i18n';
import { useResourceList, useResourceListsByFilters } from '@/lib/queries';

export const FEEDBACK_MAX_RATING = 5;
/** Ratings at or below this many stars are low ratings that need a follow-up. */
export const LOW_RATING_MAX = 2;
export const LOW_RATINGS_VIEW = 'low_ratings';
/** The low-ratings view lists at most this many of the most recent low ratings. */
export const LOW_RATINGS_LIMIT = 100;

export interface DeliveryFeedbackRow {
  id: string;
  shipment_id: string;
  driver_user_id?: string | null;
  channel?: string | null;
  rating?: number | null;
  comment?: string | null;
  submitted_at?: string | null;
  created_at?: string | null;
}

// Ratings are whole stars from 1 to 5; anything else is treated as no rating.
export function wholeStarRating(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= FEEDBACK_MAX_RATING
    ? value
    : null;
}

export function isLowRating(value: unknown): boolean {
  const rating = wholeStarRating(value);
  return rating != null && rating <= LOW_RATING_MAX;
}

// Filled and outlined stars differ in shape, so the rating never relies on colour.
export function ratingStars(rating: number): string {
  return '★'.repeat(rating) + '☆'.repeat(FEEDBACK_MAX_RATING - rating);
}

/** Compact list chip: stars and `n/5`, with the full rating for screen readers. */
export function RatingChip({ rating }: { rating: number }) {
  const { t, fmtNumber } = useI18n();
  const values = { rating: fmtNumber(rating), max: fmtNumber(FEEDBACK_MAX_RATING) };
  return (
    <span
      className={`chip chip--xs chip--${isLowRating(rating) ? 'warn' : 'neutral'} rating-chip`}
      data-rating={rating}
    >
      <span aria-hidden="true">
        {ratingStars(rating)} <bdi>{`${values.rating}/${values.max}`}</bdi>
      </span>
      <span className="sr-only">{fill(t('shipments.ratings.chipLabel'), values)}</span>
    </span>
  );
}

const byNewest = (a: DeliveryFeedbackRow, b: DeliveryFeedbackRow) =>
  String(b.submitted_at ?? b.created_at ?? '').localeCompare(String(a.submitted_at ?? a.created_at ?? ''));

const lowRatingOpts = (rating: number) => ({
  filter: { rating },
  sort: { key: 'submitted_at', dir: 'desc' as const },
  page_size: LOW_RATINGS_LIMIT,
});
const LOW_RATING_OPTS = Array.from({ length: LOW_RATING_MAX }, (_, i) => lowRatingOpts(i + 1));

/**
 * Ratings for the listed delivered shipments and, in the low-ratings view, the newest 1-2
 * star ratings with any rated shipments the current page has not loaded (read with the
 * list's own scope filter). The registry names the read capability; without one, nothing
 * is read.
 */
export function useShipmentRatings<S extends { id: string; status?: unknown }>(
  shipments: S[],
  lowView: boolean,
  shipmentFilter: Record<string, unknown> | undefined,
) {
  const registry = api.getReadRegistry() as Record<string, { capability_read?: string } | undefined>;
  const readCapability = registry.feedback_events?.capability_read ?? null;
  const allowed = useCapability(readCapability);
  const canRead = Boolean(readCapability) && allowed;

  const deliveredFilters = useMemo(
    () => shipments.filter((s) => s.status === 'delivered').map((s) => ({ shipment_id: s.id })),
    [shipments],
  );
  const listed = useResourceListsByFilters<DeliveryFeedbackRow>(
    'feedback_events',
    deliveredFilters,
    undefined,
    {
      enabled: canRead,
      retry: false,
    },
  );
  const lowQueryOptions = { enabled: canRead && lowView, retry: false };
  const low1 = useResourceList<DeliveryFeedbackRow>('feedback_events', LOW_RATING_OPTS[0], lowQueryOptions);
  const low2 = useResourceList<DeliveryFeedbackRow>('feedback_events', LOW_RATING_OPTS[1], lowQueryOptions);
  const lowQueries = [low1, low2];

  const lowRows = useMemo(
    () =>
      lowView
        ? [...(low1.data?.rows ?? []), ...(low2.data?.rows ?? [])]
            .filter((row) => isLowRating(row.rating) && row.shipment_id)
            .sort(byNewest)
            .slice(0, LOW_RATINGS_LIMIT)
        : [],
    [lowView, low1.data, low2.data],
  );
  const lowIds = useMemo(() => [...new Set(lowRows.map((row) => row.shipment_id))], [lowRows]);
  const lowTotal = (low1.data?.total ?? 0) + (low2.data?.total ?? 0);

  const missingFilters = useMemo(() => {
    const loaded = new Set(shipments.map((s) => s.id));
    return lowIds.filter((id) => !loaded.has(id)).map((id) => ({ ...shipmentFilter, identifier: id }));
  }, [lowIds, shipments, shipmentFilter]);
  const missing = useResourceListsByFilters<S>('shipments', missingFilters, undefined, { enabled: lowView });

  // A failed or denied read hides every chip rather than showing a partial rating set.
  const ratingByShipment = useMemo(() => {
    const map = new Map<string, number>();
    if (listed.error) return map;
    for (const row of [...(listed.data?.rows ?? []), ...lowRows]) {
      const rating = wholeStarRating(row.rating);
      if (rating != null && row.shipment_id) map.set(row.shipment_id, rating);
    }
    return map;
  }, [listed.data, listed.error, lowRows]);

  const lowShipments = useMemo(() => {
    const byId = new Map<string, S>();
    for (const s of [...shipments, ...(missing.data?.rows ?? [])]) byId.set(s.id, s);
    return lowIds.flatMap((id) => byId.get(id) ?? []);
  }, [lowIds, shipments, missing.data]);

  const lowError = lowQueries.find((q) => q.error)?.error ?? missing.error ?? null;
  return {
    canRead,
    listError: listed.error ?? null,
    ratingByShipment,
    lowShipments,
    lowLoading: lowQueries.some((q) => q.isLoading) || missing.isLoading,
    lowError,
    lowTruncated: lowTotal > lowRows.length,
    refetchLow: () => {
      for (const q of lowQueries) void q.refetch();
      void missing.refetch();
    },
  };
}

/** "Low ratings" view toggle; the URL holds the state, so the view survives reloads and links. */
export function LowRatingsBar({
  active,
  truncated,
  onToggle,
}: {
  active: boolean;
  truncated: boolean;
  onToggle: (next: boolean) => void;
}) {
  const { t, fmtNumber } = useI18n();
  return (
    <div className="rating-filter-bar" role="group" aria-label={t('shipments.ratings.viewLabel')}>
      <button
        type="button"
        className={`rating-filter${active ? ' is-active' : ''}`}
        aria-pressed={active}
        data-testid="shipments-low-ratings-filter"
        onClick={() => onToggle(!active)}
      >
        <span aria-hidden="true">{active ? '✓ ' : ''}★☆</span> {t('shipments.ratings.lowFilter')}
      </button>
      {active ? (
        <>
          <span className="rating-filter-bar__status" data-testid="shipments-low-ratings-status">
            {truncated
              ? fill(t('shipments.ratings.lowActiveTruncated'), { count: fmtNumber(LOW_RATINGS_LIMIT) })
              : t('shipments.ratings.lowActive')}
          </span>
          <Button
            label={t('shipments.ratings.clearFilter')}
            kind="ghost"
            size="sm"
            iconName="close"
            onClick={() => onToggle(false)}
          />
        </>
      ) : null}
    </div>
  );
}
