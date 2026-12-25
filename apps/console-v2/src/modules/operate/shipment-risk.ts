import { lookupRow } from '@/lib/api';
import { dateInputValueInZone, isCalendarDate } from '@/lib/date-input';
import { DISPLAY_TIME_ZONE } from '@/lib/i18n';

/**
 * FE-derived risk indicator. Canonical `public.shipments` has no `risk_flag`
 * column; risk is computed from status (failed_attempt or stalled OFD) until
 * a `resolve_shipment_risk_v1(shipment_id)` policy resolver lands.
 * Parity with seed projection at `seed-raw/domain-shipments.js`.
 *
 * W13-2: exported so other consumers (dashboard ShipmentsQueueBody, etc.)
 * derive risk from canonical fields instead of reading the removed
 * fictional `risk_flag` column.
 */
export function isShipmentRisk(
  s: { status?: string; promised_delivery_date?: string } & Record<string, unknown>,
  timeZone: string = DISPLAY_TIME_ZONE,
): boolean {
  // W71-Operate (Cycle F-R-11) closure — risk derivation resolves through
  // canonical `shipment_status` metadata flags (`is_at_risk_eligible` /
  // `requires_promised_check`) instead of inline literal compares.
  // AGENTS.md §2 (ZERO HARDCODING) + §6 (row-driven by configuration).
  const statusValue = s.status ?? '';
  const statusMeta = (lookupRow('shipment_status', statusValue)?.metadata ?? {}) as {
    is_at_risk_eligible?: boolean;
    requires_promised_check?: boolean;
  };
  if (statusMeta.is_at_risk_eligible === true) return true;
  if (statusMeta.requires_promised_check === true && s.promised_delivery_date) {
    // OFD past promised date is at-risk.
    if (isCalendarDate(s.promised_delivery_date)) {
      // A bare date is late once its whole day has passed where the operator works.
      return s.promised_delivery_date < dateInputValueInZone(new Date(), timeZone);
    }
    const promised = new Date(s.promised_delivery_date).getTime();
    if (!Number.isNaN(promised) && promised < Date.now()) return true;
  }
  return false;
}
