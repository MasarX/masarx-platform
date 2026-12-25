// recovery-labels.ts: words for the suggested next step, the reason a delivery
// failed and the service type, shared by the map and the queues.
import { catalogLabel } from '@/lib/decision-labels';
import type { Translate } from '@/lib/i18n';

const NDR_RETURN_TO_BRANCH_ACTION = 'hold_at_branch';

export function recommendationLabel(
  action: string,
  t: Translate,
  fallback = t('exceptions.recommendation.other'),
): string {
  switch (action) {
    case 'retry':
    case 'reattempt':
      return t('common.retry');
    case 'reschedule':
      return t('common.reschedule');
    case 'cancel':
      return t('common.cancel');
    case 'reassign':
      return t('common.reassign');
    case 'rtb':
    case 'return_to_branch':
    case NDR_RETURN_TO_BRANCH_ACTION:
      return t('exceptions.returnToBranch');
    case 'return_to_sender':
      return t('exceptions.recommendation.sender_return');
    default:
      return catalogLabel(t, 'exceptions.recommendation', action) ?? fallback;
  }
}

/** The recorded reason in plain words. A code the catalog does not know is shown as written. */
export function returnReasonLabel(reason: unknown, t: Translate): string | null {
  const raw = typeof reason === 'string' ? reason.trim() : '';
  if (!raw) return null;
  return catalogLabel(t, 'returnedToBranch.reasons', raw) ?? raw.replace(/_/g, ' ');
}

/** The service type in plain words. A code the catalog does not know is shown as written. */
export function serviceLabel(service: unknown, fallback: string, t: Translate): string {
  const raw = typeof service === 'string' ? service.trim() : '';
  if (!raw) return fallback;
  return catalogLabel(t, 'returnedToBranch.services', raw.toLowerCase()) ?? raw.replace(/[_-]+/g, ' ');
}
