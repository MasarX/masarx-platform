// Low-rating follow-up deep link (#2582): Shipments opens the existing Support cases
// "New case" form pre-linked to one shipment. The link only carries what the form shows;
// `create_support_case_v1` still checks `support.write` and stores the shipment as
// `resource_type = 'shipment'`, `resource_id = <shipment id>`.
import { useMemo } from 'react';
import { fill, type Translate } from './i18n';
import { readUrlParam, useUrlSource, type UrlParamSource } from './url-params';

const SHIPMENT_PARAM = 'new_case_shipment';
const TRACKING_PARAM = 'new_case_tracking';
const RATING_PARAM = 'new_case_rating';
const MAX_RATING = 5;

export interface SupportCaseShipmentPrefill {
  shipmentId: string;
  tracking: string | null;
  rating: number | null;
}

export function supportCaseFollowUpHref({
  shipmentId,
  tracking,
  rating,
}: SupportCaseShipmentPrefill): string {
  const params = new URLSearchParams({ [SHIPMENT_PARAM]: shipmentId });
  if (tracking) params.set(TRACKING_PARAM, tracking);
  if (rating != null) params.set(RATING_PARAM, String(rating));
  return `/support/cases?${params.toString()}`;
}

// The router's search serializer JSON-quotes number-like strings (`2` becomes `"2"`), so a
// quoted value is unwrapped before use.
function plainParam(name: string, source: UrlParamSource): string | null {
  const value = readUrlParam(name, source);
  if (!value || !/^".*"$/.test(value)) return value;
  try {
    const parsed: unknown = JSON.parse(value);
    return typeof parsed === 'string' && parsed.trim() ? parsed.trim() : null;
  } catch {
    return value;
  }
}

export function readSupportCaseShipmentPrefill(source: UrlParamSource): SupportCaseShipmentPrefill | null {
  const shipmentId = plainParam(SHIPMENT_PARAM, source);
  if (!shipmentId) return null;
  const rating = Number(plainParam(RATING_PARAM, source));
  return {
    shipmentId,
    tracking: plainParam(TRACKING_PARAM, source),
    rating: Number.isInteger(rating) && rating >= 1 && rating <= MAX_RATING ? rating : null,
  };
}

export function useSupportCaseShipmentPrefill(): SupportCaseShipmentPrefill | null {
  const { search, hash } = useUrlSource();
  return useMemo(() => readSupportCaseShipmentPrefill({ search, hash }), [search, hash]);
}

/** The form's starting subject and the shipment link sent to `create_support_case_v1`. */
export function shipmentCaseDefaults(prefill: SupportCaseShipmentPrefill | null | undefined, t: Translate) {
  if (!prefill) return { subject: '', link: {} };
  const { tracking, rating } = prefill;
  return {
    subject:
      tracking && rating != null
        ? fill(t('supportCases.newCaseForm.lowRatingSubject'), { rating, max: MAX_RATING, tracking })
        : '',
    link: { resource_type: 'shipment', resource_id: prefill.shipmentId },
  };
}

/** Names the linked shipment by tracking number; an internal id is never shown. */
export function LinkedShipmentNote({
  prefill,
  t,
}: {
  prefill: SupportCaseShipmentPrefill | null | undefined;
  t: Translate;
}) {
  if (!prefill?.tracking) return null;
  return (
    <p className="state__hint" data-testid="support-new-linked-shipment">
      {t('supportCases.newCaseForm.linkedShipment')}: <bdi>{prefill.tracking}</bdi>
    </p>
  );
}
